// Browser tests for the side panel's Diff tab (T4). The page gets a stand-in for the Electron
// bridge whose git methods answer from a scripted repository state, so the real window renders.
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';

const LOCAL_ID = '0f8fad5b-d9cb-469f-a165-70867728950e';
const REMOTE_ID = '16fd2706-8baf-433b-82eb-8c7fada847da';
const HOST_ID = '11111111-1111-4111-8111-111111111111';

type Scenario = 'not_repo' | 'clean' | 'changes' | 'large' | 'home_repo';
type FakeGit = {
  calls: [string, ...unknown[]][];
  status: GitStatus;
  diffs: Record<GitView, GitDiff | string>;
  branches: { local: string[]; remote: string[]; truncated: boolean };
  commitResult: 'committed' | 'nothing_to_commit' | string;
  pushError: string;
  statusError: string;
  /** "Let AI write it": the reply, or an error, after aiDelayMs unless cancelled first. */
  aiReply: string;
  aiError: string;
  aiDelayMs: number;
  cancelled: string[];
  emit: (event: PiEvent) => void;
};

async function openApp(page: Page, scenario: Scenario, size = { width: 1280, height: 800 }, title = 'Local project', ai = false) {
  await page.setViewportSize(size);
  await page.addInitScript(({ localId, remoteId, hostId, scenario: kind, title: sessionTitle, ai: withAi }) => {
    const lines = (count: number, prefix: string) => Array.from({ length: count }, (_, index) => ({ type: 'add' as const, text: `${prefix} line ${index + 1}`, newLine: index + 1 }));
    const file = (path: string, extra: Partial<GitDiffFile> = {}): GitDiffFile => ({
      status: 'modified', path, oldPath: null, additions: 2, deletions: 1, binary: false, truncated: false, omitted: false,
      hunks: [{ header: '@@ -1,3 +1,4 @@ function main()', oldStart: 1, oldLines: 3, newStart: 1, newLines: 4, lines: [
        { type: 'context', text: 'const a = 1;', oldLine: 1, newLine: 1 },
        { type: 'del', text: 'const b = 2;', oldLine: 2 },
        { type: 'add', text: 'const b = 3;', newLine: 2 },
        { type: 'add', text: 'const c = 4;', newLine: 3 },
        { type: 'context', text: 'export { a, b };', oldLine: 3, newLine: 4 },
      ] }],
      ...extra,
    });
    const empty = (view: GitView, extra = {}): GitDiff => ({ view, files: [], truncated: false, notes: [], ...extra });
    const repo = (extra = {}): GitStatus => ({ repo: true, branch: 'feature', detached: false, empty: false, head: 'a'.repeat(40), upstream: null, upstreamGone: false, ahead: 0, behind: 0, changes: 0, hasOrigin: true, base: { name: 'origin/main', source: 'origin_head' }, baseError: null, ...extra });
    let listener: ((event: PiEvent) => void) | null = null;
    const cancels = new Map<string, () => void>();
    const fake: FakeGit = {
      calls: [], status: kind === 'not_repo' ? { repo: false } : kind === 'home_repo' ? { repo: false, homeRepo: true } : repo(),
      diffs: { uncommitted: empty('uncommitted'), unpushed: empty('unpushed', { commits: [], upstream: null }), branch: empty('branch', { base: { name: 'origin/main', source: 'origin_head' } }) },
      branches: { local: ['feature', 'main', 'release'], remote: ['origin/main'], truncated: false },
      commitResult: 'committed', pushError: '', statusError: '',
      aiReply: 'feat: add the AI-written change\n\nExplain why.', aiError: '', aiDelayMs: 50, cancelled: [],
      emit: (event) => listener?.(event),
    };
    if (kind === 'changes') {
      fake.status = repo({ changes: 3 });
      fake.diffs.uncommitted = { view: 'uncommitted', truncated: false, notes: [], files: [
        file('src/app.ts'),
        { ...file('docs/new name.md'), status: 'renamed', oldPath: 'docs/old name.md', additions: 0, deletions: 0, hunks: [] },
        { ...file('assets/logo.png'), status: 'added', binary: true, additions: 0, deletions: 0, hunks: [] },
      ] };
      fake.diffs.branch = { view: 'branch', truncated: false, notes: [], base: { name: 'origin/main', source: 'origin_head' }, files: [file('src/app.ts')] };
    }
    if (kind === 'large') {
      // 10,000 changed lines: two files at git's 5,000-line cap, the first cut short there.
      fake.status = repo({ changes: 2 });
      fake.diffs.uncommitted = { view: 'uncommitted', truncated: true, notes: ['Files over 5,000 diff lines are cut short.'], files: [
        { ...file('big/one.txt'), status: 'added', additions: 8000, deletions: 0, truncated: true, hunks: [{ header: '@@ -0,0 +1,8000 @@', oldStart: 0, oldLines: 0, newStart: 1, newLines: 8000, lines: lines(5000, 'one') }] },
        { ...file('big/two.txt'), status: 'added', additions: 5000, deletions: 0, hunks: [{ header: '@@ -0,0 +1,5000 @@', oldStart: 0, oldLines: 0, newStart: 1, newLines: 5000, lines: lines(5000, 'two') }] },
      ] };
    }
    (window as unknown as { __git: FakeGit }).__git = fake;
    const answer = async <T,>(value: T | string): Promise<T> => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      if (typeof value === 'string') throw new Error(`Error invoking remote method 'git:diff': Error: ${value}`);
      return structuredClone(value);
    };
    const saved = (id: string, name: string, extra = {}) => ({
      id, title: name, cwd: '/home/me/project', modelId: 'test/test-model', effort: 'medium', createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-02T00:00:00.000Z', state: 'idle', ...extra,
    });
    const host = { id: hostId, kind: 'ssh', label: 'Dev box', alias: 'dev-box', autoReconnect: false, status: 'connected' };
    (window as unknown as { railyard: unknown }).railyard = {
      inspect: async () => ({ status: 'ready', version: '1.9.1', models: [{ id: 'test/test-model', name: 'Test Model', provider: 'test' }] }),
      checkAuth: async () => ({ status: 'ready', provider: 'test', source: 'api-key' }),
      thinkingLevels: async () => ['low', 'medium', 'high'],
      chooseProject: async () => null,
      startSession: async ({ sessionId }: { sessionId: string }) => ({ sessionId }),
      prompt: async () => ({ accepted: true }),
      stopSession: async () => ({ stopped: true }),
      listSessions: async () => [saved(localId, sessionTitle), saved(remoteId, 'Remote project', { hostId, updatedAt: '2026-01-01T00:00:00.000Z' })],
      loadSession: async () => ({ turns: [] }),
      openSession: async (_sessionId: string, id?: string) => ({ hostId: id ?? 'local' }),
      onEvent: (callback: (event: PiEvent) => void) => { listener = callback; return () => { listener = null; }; },
      hosts: {
        list: async () => [host], add: async () => host, remove: async () => ({ removed: true }), connect: async () => host, disconnect: async () => host,
        listDirectories: async () => ({ path: '/home/me', parent: '/home', home: '/home/me', entries: [] }), setAutoReconnect: async () => host,
      },
      git: {
        status: async (sessionId: string, base?: string) => {
          fake.calls.push(['status', sessionId, base]);
          if (fake.statusError) { await new Promise((resolve) => setTimeout(resolve, 5)); throw new Error(`Error invoking remote method 'git:status': Error: ${fake.statusError}`); }
          return answer(fake.status);
        },
        diff: async (sessionId: string, view: GitView, base?: string) => { fake.calls.push(['diff', sessionId, view, base]); return answer(fake.diffs[view]); },
        branches: async (sessionId: string) => { fake.calls.push(['branches', sessionId]); return answer(fake.branches); },
        commit: async (sessionId: string, message: string) => {
          fake.calls.push(['commit', sessionId, message]);
          await new Promise((resolve) => setTimeout(resolve, 5));
          if (fake.commitResult === 'nothing_to_commit') return { result: 'nothing_to_commit' };
          if (fake.commitResult !== 'committed') throw new Error(`Error invoking remote method 'git:commit': Error: ${fake.commitResult}`);
          // The repository after the commit: nothing uncommitted, one commit not yet published.
          const files = (fake.diffs.uncommitted as GitDiff).files;
          fake.status = { ...(fake.status as object), changes: 0 } as GitStatus;
          fake.diffs.uncommitted = empty('uncommitted');
          fake.diffs.unpushed = { view: 'unpushed', truncated: false, notes: [], files, upstream: null, base: { name: 'origin/main', source: 'origin_head' },
            commits: [{ sha: 'b'.repeat(40), shortSha: 'bbbbbbb', subject: message.split('\n')[0], author: 'Me', time: 1 }] };
          fake.diffs.branch = { view: 'branch', truncated: false, notes: [], files, base: { name: 'origin/main', source: 'origin_head' } };
          return { result: 'committed', commit: 'b'.repeat(40), branch: 'feature' };
        },
        push: async (sessionId: string) => {
          fake.calls.push(['push', sessionId]);
          await new Promise((resolve) => setTimeout(resolve, 5));
          if (fake.pushError) throw new Error(`Error invoking remote method 'git:push': Error: ${fake.pushError}`);
          fake.status = { ...(fake.status as object), upstream: 'origin/feature', ahead: 0 } as GitStatus;
          fake.diffs.unpushed = empty('unpushed', { commits: [], upstream: 'origin/feature' });
          return { result: 'pushed', branch: 'feature', remote: 'origin', remoteBranch: 'feature', setUpstream: true, upToDate: false };
        },
        ...(withAi ? {
          commitMessage: (sessionId: string, requestId: string) => {
            fake.calls.push(['commitMessage', sessionId, requestId]);
            return new Promise((resolve, reject) => {
              const timer = setTimeout(() => {
                if (fake.aiError) reject(new Error(`Error invoking remote method 'git:commit-message': Error: ${fake.aiError}`));
                else resolve({ message: fake.aiReply });
              }, fake.aiDelayMs);
              cancels.set(requestId, () => { clearTimeout(timer); reject(new Error("Error invoking remote method 'git:commit-message': Error: Writing the message was cancelled.")); });
            });
          },
          cancelCommitMessage: async (requestId: string) => {
            fake.calls.push(['cancelCommitMessage', requestId]);
            fake.cancelled.push(requestId);
            const cancel = cancels.get(requestId);
            cancels.delete(requestId);
            cancel?.();
            return { cancelled: Boolean(cancel) };
          },
        } : {}),
      },
    };
  }, { localId: LOCAL_ID, remoteId: REMOTE_ID, hostId: HOST_ID, scenario, title, ai });
  await page.goto('/');
  await expect(page.getByLabel('Model')).toHaveValue('test/test-model');
  await selectSession(page, title);
}

const selectSession = async (page: Page, title: string) => {
  await page.getByRole('navigation', { name: 'Local sessions' }).getByRole('button', { name: title }).click();
  await expect(page.getByRole('heading', { level: 1 })).toHaveText(title);
};

const git = (page: Page) => page.evaluate(() => {
  const { emit: _emit, ...rest } = (window as unknown as { __git: FakeGit }).__git;
  return rest;
});
const setGit = (page: Page, values: Partial<Omit<FakeGit, 'calls' | 'emit' | 'cancelled'>>) => page.evaluate((next) => Object.assign((window as unknown as { __git: FakeGit }).__git, next), values);
const statusCalls = async (page: Page) => (await git(page)).calls.filter(([name]) => name === 'status').length;
const header = (page: Page) => page.getByRole('group', { name: 'Side panel' });
const diffPanel = (page: Page) => page.getByRole('tabpanel', { name: 'Diff' });
const section = (page: Page, name: RegExp) => diffPanel(page).getByRole('region', { name });
const openDiff = async (page: Page) => {
  await header(page).getByRole('button', { name: 'Diff' }).click();
  await expect(diffPanel(page)).toBeVisible();
};

// How long the page's main thread was blocked (the summed length of its long tasks, 50 ms and
// over) from `startBlockedTime` to `blockedTime`. Unlike wall-clock time around Playwright
// actions, it leaves out the test driver's own round trips, which grow a lot under CPU load.
type BlockedTimer = { observer: PerformanceObserver; total: number };
const startBlockedTime = (page: Page) => page.evaluate(() => {
  const timer = { total: 0 } as BlockedTimer;
  timer.observer = new PerformanceObserver((list) => { for (const entry of list.getEntries()) timer.total += entry.duration; });
  timer.observer.observe({ type: 'longtask' });
  (window as unknown as { __blocked: BlockedTimer }).__blocked = timer;
});
const blockedTime = (page: Page) => page.evaluate(() => {
  const timer = (window as unknown as { __blocked: BlockedTimer }).__blocked;
  for (const entry of timer.observer.takeRecords()) timer.total += entry.duration;
  timer.observer.disconnect();
  return timer.total;
});

test('a folder inside a repository at the home folder says the Diff tab is off for it', async ({ page }) => {
  await openApp(page, 'home_repo');
  await openDiff(page);
  await expect(diffPanel(page).getByRole('heading', { name: 'The Diff tab is off for this folder' })).toBeVisible();
  await expect(diffPanel(page).getByText('inside the git repository at your home folder (~)')).toBeVisible();
  expect((await git(page)).calls).toEqual([['status', LOCAL_ID, undefined]]);
});

test('a folder outside git says "Not a git repository"', async ({ page }) => {
  await openApp(page, 'not_repo');
  await openDiff(page);
  await expect(diffPanel(page).getByRole('heading', { name: 'Not a git repository' })).toBeVisible();
  await expect(diffPanel(page).getByRole('button', { name: 'Refresh diff' })).toBeVisible();
  const calls = (await git(page)).calls;
  expect(calls).toEqual([['status', LOCAL_ID, undefined]]);
});

test('a clean repository shows three empty sections, no Push, and Commit disabled', async ({ page }) => {
  await openApp(page, 'clean');
  await openDiff(page);
  await expect(diffPanel(page).getByText('On feature · not published')).toBeVisible();
  await expect(section(page, /^Uncommitted/u)).toContainText('No uncommitted changes.');
  await expect(section(page, /^Unpushed/u)).toContainText('No unpushed commits.');
  await expect(section(page, /^Branch vs origin\/main/u)).toContainText('No changes against origin/main.');
  await expect(diffPanel(page).getByRole('button', { name: 'Commit…' })).toBeDisabled();
  await expect(diffPanel(page).getByRole('button', { name: /^(Push|Publish)/u })).toHaveCount(0);
  // Every call names the session only.
  for (const call of (await git(page)).calls) expect(call[1]).toBe(LOCAL_ID);
});

test('changes list with counts, expand to a diff with line numbers, and mark binaries and renames', async ({ page }) => {
  await openApp(page, 'changes');
  await openDiff(page);
  const uncommitted = section(page, /^Uncommitted/u);
  await expect(uncommitted.getByRole('button', { name: /^Uncommitted/u })).toHaveText(/3 files/u);
  const app = uncommitted.getByRole('button', { name: 'src/app.ts, modified, 2 added, 1 removed' });
  await expect(app).toContainText('+2');
  await expect(app).toContainText('−1');
  await expect(uncommitted.getByRole('button', { name: 'docs/old name.md → docs/new name.md, renamed, 0 added, 0 removed' })).toBeVisible();
  const binary = uncommitted.getByRole('button', { name: 'assets/logo.png, added, binary' });
  await expect(binary).toContainText('Binary');

  await app.click();
  await expect(app).toHaveAttribute('aria-expanded', 'true');
  const body = uncommitted.getByRole('region', { name: 'Changes in src/app.ts' });
  await expect(body.locator('.diff-hunk')).toHaveText('@@ -1,3 +1,4 @@ function main()');
  const rows = await body.locator('.diff-line').evaluateAll((elements) => elements.map((element) => [...element.children].map((cell) => cell.textContent)));
  expect(rows).toEqual([
    ['1', '1', ' const a = 1;'], ['2', '', '-const b = 2;'], ['', '2', '+const b = 3;'], ['', '3', '+const c = 4;'], ['3', '4', ' export { a, b };'],
  ]);
  await binary.click();
  await expect(uncommitted.getByRole('region', { name: 'Changes in assets/logo.png' })).toHaveText('Binary file, not shown.');
  await app.click();
  await expect(body).toHaveCount(0);
  await expect(section(page, /^Branch vs origin\/main/u).getByRole('button', { name: /^src\/app\.ts/u })).toBeVisible();

  // An untracked nested repository: marked, with its note in place of a diff.
  const note = 'A nested git repository; committed as a link to its current commit.';
  const listed = (await git(page)).diffs.uncommitted as GitDiff;
  await setGit(page, { diffs: { ...(await git(page)).diffs, uncommitted: { ...listed, files: [...listed.files,
    { status: 'added', kind: 'repository', path: 'vendor/lib', oldPath: null, additions: 0, deletions: 0, binary: false, hunks: [], truncated: false, omitted: false, note }] } } });
  await diffPanel(page).getByRole('button', { name: 'Refresh diff' }).click();
  const nested = uncommitted.getByRole('button', { name: 'vendor/lib, added, nested repository' });
  await expect(nested).toContainText('Repository');
  await nested.click();
  await expect(uncommitted.getByRole('region', { name: 'Changes in vendor/lib' })).toHaveText(note);
});

test('commit with a typed message, then publish and push with their own labels', async ({ page }) => {
  await openApp(page, 'changes');
  await openDiff(page);
  await diffPanel(page).getByRole('button', { name: 'Commit…' }).click();
  const box = diffPanel(page).getByRole('group', { name: 'Commit all changes' });
  const message = box.getByRole('textbox', { name: 'Commit message' });
  await expect(message).toBeFocused();
  await expect(box.getByRole('button', { name: 'Write message' })).toBeEnabled();
  await expect(box.getByRole('button', { name: 'Let AI write it' })).toBeDisabled();
  const commit = box.getByRole('button', { name: 'Commit', exact: true });
  await expect(commit).toBeDisabled();
  await message.fill('   ');
  await expect(commit).toBeDisabled();
  const text = 'Use "three" for b $(not run)\n\nWith a body.';
  await message.fill(text);
  await expect(commit).toBeEnabled();

  // The draft survives switching sessions.
  await selectSession(page, 'Remote project');
  await expect(page.getByRole('tabpanel', { name: 'Diff' })).toHaveCount(0);
  await selectSession(page, 'Local project');
  await openDiff(page);
  await diffPanel(page).getByRole('button', { name: 'Commit…' }).click();
  await expect(message).toHaveValue(text);

  await commit.click();
  await expect(box).toHaveCount(0);
  expect((await git(page)).calls.filter(([name]) => name === 'commit')).toEqual([['commit', LOCAL_ID, text]]);
  await expect(section(page, /^Uncommitted/u)).toContainText('No uncommitted changes.');
  const unpushed = section(page, /^Unpushed/u);
  await expect(unpushed.getByRole('list', { name: 'Unpushed commits' })).toContainText('bbbbbbb');
  await expect(unpushed.getByRole('list', { name: 'Unpushed commits' })).toContainText('Use "three" for b $(not run)');
  const publish = unpushed.getByRole('button', { name: 'Publish feature to origin' });
  await expect(publish).toBeFocused();
  await expect(diffPanel(page).getByRole('status').filter({ hasText: 'Committed bbbbbbb' })).toBeVisible();

  await publish.click();
  await expect(diffPanel(page).getByText('Pushed to origin/feature.')).toBeVisible();
  await expect(unpushed).toContainText('No unpushed commits.');
  await expect(unpushed.getByRole('button', { name: /^(Push|Publish)/u })).toHaveCount(0);
  await expect(section(page, /^Branch vs origin\/main/u).getByRole('button', { name: /^src\/app\.ts/u })).toBeVisible();

  // With an upstream and commits ahead, the button pushes to it.
  await setGit(page, {
    status: { repo: true, branch: 'feature', detached: false, empty: false, head: 'c'.repeat(40), upstream: 'origin/feature', upstreamGone: false, ahead: 1, behind: 0, changes: 0, hasOrigin: true, base: { name: 'origin/main', source: 'origin_head' }, baseError: null },
    diffs: { ...(await git(page)).diffs, unpushed: { view: 'unpushed', files: [], truncated: false, notes: [], upstream: 'origin/feature', commits: [{ sha: 'c'.repeat(40), shortSha: 'ccccccc', subject: 'Next', author: 'Me', time: 2 }] } },
  });
  await diffPanel(page).getByRole('button', { name: 'Refresh diff' }).click();
  await expect(unpushed.getByRole('button', { name: 'Push to origin/feature' })).toBeVisible();

  // An upstream with another name: no Push button, the reason instead.
  const blocked = 'This branch tracks origin/main, a branch with another name. Push it from a terminal.';
  await setGit(page, { status: { ...(await git(page)).status, upstream: 'origin/main', pushBlocked: blocked } as GitStatus });
  await diffPanel(page).getByRole('button', { name: 'Refresh diff' }).click();
  await expect(unpushed.getByRole('note').filter({ hasText: blocked })).toBeVisible();
  await expect(unpushed.getByRole('button', { name: /^(Push|Publish)/u })).toHaveCount(0);
});

test('git errors show as one short line in the tab', async ({ page }) => {
  await openApp(page, 'changes');
  await setGit(page, { statusError: 'That project folder is unavailable. Choose it again and retry.' });
  await openDiff(page);
  await expect(diffPanel(page).getByRole('alert')).toHaveText('That project folder is unavailable. Choose it again and retry.');
  await setGit(page, { statusError: '' });
  await diffPanel(page).getByRole('button', { name: 'Try again' }).click();
  await expect(section(page, /^Uncommitted/u)).toBeVisible();

  // A section that fails shows its own error; the others still show.
  const diffs = (await git(page)).diffs;
  await setGit(page, { diffs: { ...diffs, branch: 'No base branch was found (origin/HEAD, main or master). Pick one.' } });
  await diffPanel(page).getByRole('button', { name: 'Refresh diff' }).click();
  await expect(section(page, /^Branch vs/u)).toContainText('No base branch was found (origin/HEAD, main or master). Pick one.');
  await expect(section(page, /^Uncommitted/u).getByRole('button', { name: /^src\/app\.ts/u })).toBeVisible();

  // A failed commit keeps the box and the message.
  await setGit(page, { commitResult: 'git does not know your name and email. Set user.name and user.email in a terminal.' });
  await diffPanel(page).getByRole('button', { name: 'Commit…' }).click();
  await diffPanel(page).getByRole('textbox', { name: 'Commit message' }).fill('Keep me');
  await diffPanel(page).getByRole('button', { name: 'Commit', exact: true }).click();
  await expect(diffPanel(page).getByRole('alert')).toHaveText('git does not know your name and email. Set user.name and user.email in a terminal.');
  await expect(diffPanel(page).getByRole('textbox', { name: 'Commit message' })).toHaveValue('Keep me');
  await diffPanel(page).getByRole('button', { name: 'Dismiss error' }).click();
  await expect(diffPanel(page).getByRole('alert')).toHaveCount(0);

  // A rejected push.
  await setGit(page, { commitResult: 'committed', pushError: 'The push was rejected: origin/feature has commits this branch does not. Update the branch in a terminal, then push again.\nhint: long stderr that is not shown' });
  await diffPanel(page).getByRole('button', { name: 'Commit', exact: true }).click();
  await diffPanel(page).getByRole('button', { name: 'Publish feature to origin' }).click();
  await expect(diffPanel(page).getByRole('alert')).toHaveText('The push was rejected: origin/feature has commits this branch does not. Update the branch in a terminal, then push again.');
});

test('a malformed git reply shows an error in the tab, and the app stays usable', async ({ page }) => {
  await openApp(page, 'changes');
  await openDiff(page);
  const uncommitted = section(page, /^Uncommitted/u);
  await expect(uncommitted.getByRole('button', { name: /^src\/app\.ts/u })).toBeVisible();
  const diffs = (await git(page)).diffs;
  // A reply without a file list: that section says so, the others still show.
  await setGit(page, { diffs: { ...diffs, uncommitted: {} as GitDiff } });
  await diffPanel(page).getByRole('button', { name: 'Refresh diff' }).click();
  await expect(uncommitted).toContainText('The diff could not be read.');
  await expect(section(page, /^Branch vs origin\/main/u).getByRole('button', { name: /^src\/app\.ts/u })).toBeVisible();

  // A file whose hunks are not a list breaks only the Diff tab, which can be reloaded.
  const good = diffs.uncommitted as GitDiff;
  await setGit(page, { diffs: { ...diffs, uncommitted: { ...good, files: [{ ...good.files[0], hunks: null as unknown as GitDiffHunk[] }] } } });
  await diffPanel(page).getByRole('button', { name: 'Refresh diff' }).click();
  await uncommitted.getByRole('button', { name: /^src\/app\.ts/u }).click();
  await expect(diffPanel(page).getByRole('alert')).toContainText('The Diff tab hit an error.');
  // The rest of the window still works: the chat and the session list.
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Local project');
  await setGit(page, { diffs });
  await selectSession(page, 'Remote project');
  await selectSession(page, 'Local project');
  // The panel stays open on the Diff tab, which is drawn afresh.
  await expect(uncommitted.getByRole('button', { name: /^src\/app\.ts/u })).toBeVisible();
  await uncommitted.getByRole('button', { name: /^src\/app\.ts/u }).click();
  await setGit(page, { diffs: { ...diffs, uncommitted: { ...good, files: [{ ...good.files[0], hunks: null as unknown as GitDiffHunk[] }] } } });
  await diffPanel(page).getByRole('button', { name: 'Refresh diff' }).click();
  await expect(diffPanel(page).getByRole('alert')).toContainText('The Diff tab hit an error.');
  await setGit(page, { diffs });
  await diffPanel(page).getByRole('button', { name: 'Reload tab' }).click();
  await expect(uncommitted.getByRole('button', { name: /^src\/app\.ts/u })).toBeVisible();
  await expect(page.getByLabel('Model')).toBeEnabled();
});

test('a 10,000-line diff renders without freezing, drawn in steps, with the cut-short notes', async ({ page }) => {
  await openApp(page, 'large');
  await openDiff(page);
  const uncommitted = section(page, /^Uncommitted/u);
  await expect(uncommitted.getByRole('note').first()).toHaveText('Files over 5,000 diff lines are cut short.');
  // Measured on a 4-core Linux box: drawing both files whole (5,000 lines each) blocked the main
  // thread for about 3 s even when idle; drawing 1,000 lines of each, 0.8 s idle and at most
  // 1.1 s with the CPUs heavily oversubscribed.
  await startBlockedTime(page);
  await uncommitted.getByRole('button', { name: /^big\/one\.txt/u }).click();
  await uncommitted.getByRole('button', { name: /^big\/two\.txt/u }).click();
  await expect(uncommitted.getByRole('region', { name: 'Changes in big/two.txt' }).locator('.diff-line').first()).toBeVisible();
  expect(await blockedTime(page)).toBeLessThan(2000);
  const one = uncommitted.getByRole('region', { name: 'Changes in big/one.txt' });
  await expect(one.locator('.diff-line')).toHaveCount(1000);
  await expect(one.getByRole('note')).toHaveText("This file's diff is cut short at 5,000 lines.");
  await one.getByRole('button', { name: 'Show 1,000 more lines of 4,000 lines left' }).click();
  await expect(one.locator('.diff-line')).toHaveCount(2000);
  // The composer still takes typing at once.
  const composer = page.getByRole('combobox', { name: 'Message', exact: true });
  await startBlockedTime(page);
  await composer.fill('still responsive');
  await expect(composer).toHaveValue('still responsive');
  expect(await blockedTime(page)).toBeLessThan(1000);
});

test('the tab refreshes when it opens, when a Pi turn settles, on window focus and with the button', async ({ page }) => {
  await openApp(page, 'clean');
  expect(await statusCalls(page)).toBe(0);
  await openDiff(page);
  await expect.poll(() => statusCalls(page)).toBe(1);
  await expect(section(page, /^Uncommitted/u)).toContainText('No uncommitted changes.');

  // Pi changed a file during a turn in this session.
  await setGit(page, { diffs: { ...(await git(page)).diffs, uncommitted: { view: 'uncommitted', truncated: false, notes: [], files: [{ status: 'added', path: 'fake-pi.txt', oldPath: null, additions: 1, deletions: 0, binary: false, truncated: false, omitted: false, hunks: [] }] } } });
  await page.evaluate((sessionId) => (window as unknown as { __git: FakeGit }).__git.emit({ type: 'settled', sessionId, turnId: 't1', aborted: false, failed: false }), LOCAL_ID);
  await expect(section(page, /^Uncommitted/u).getByRole('button', { name: /^fake-pi\.txt/u })).toBeVisible();
  expect(await statusCalls(page)).toBe(2);
  // Another session's turn does not refresh this one.
  await page.evaluate((sessionId) => (window as unknown as { __git: FakeGit }).__git.emit({ type: 'settled', sessionId, turnId: 't2', aborted: false, failed: false }), REMOTE_ID);
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect.poll(() => statusCalls(page)).toBe(3);
  await diffPanel(page).getByRole('button', { name: 'Refresh diff' }).click();
  await expect.poll(() => statusCalls(page)).toBe(4);
  // Hidden tabs do not refresh; showing the tab again does.
  await page.keyboard.press('Control+\\');
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await page.waitForTimeout(100);
  expect(await statusCalls(page)).toBe(4);
  await page.keyboard.press('Control+\\');
  await expect.poll(() => statusCalls(page)).toBe(5);
});

test('the base branch can be picked, and is remembered for the session after a relaunch', async ({ page }) => {
  await openApp(page, 'changes');
  await openDiff(page);
  const picker = diffPanel(page).getByRole('combobox', { name: 'Base branch' });
  await expect(picker).toHaveValue('');
  await expect(picker.locator('option').first()).toHaveText('Default (origin/main)');
  await picker.selectOption('release');
  await expect.poll(async () => (await git(page)).calls.filter(([name, , view]) => name === 'diff' && view === 'branch').at(-1)).toEqual(['diff', LOCAL_ID, 'branch', 'release']);
  await page.reload();
  await expect(page.getByLabel('Model')).toHaveValue('test/test-model');
  await selectSession(page, 'Local project');
  await openDiff(page);
  await expect(diffPanel(page).getByRole('combobox', { name: 'Base branch' })).toHaveValue('release');
  expect((await git(page)).calls[0]).toEqual(['status', LOCAL_ID, 'release']);
});

test('T6: a remote session\'s Diff tab asks main by session ID, which runs git on the host', async ({ page }) => {
  await openApp(page, 'changes');
  await selectSession(page, 'Remote project');
  await openDiff(page);
  await expect(section(page, /Uncommitted/u)).toBeVisible();
  await expect.poll(async () => (await git(page)).calls.filter(([, sessionId]) => sessionId === REMOTE_ID).map(([name]) => name)).toContain('status');
  await expect(diffPanel(page)).not.toContainText('not available');
  expect((await git(page)).calls.every(([name, sessionId]) => sessionId === REMOTE_ID || name === 'cancelCommitMessage')).toBe(true);
});

test('keyboard only: open the tab, expand a file, write a message and commit', async ({ page }) => {
  await openApp(page, 'changes');
  await page.keyboard.press('Control+\\');
  await expect(page.getByRole('tab', { name: 'Diff' })).toBeFocused();
  await expect(section(page, /^Uncommitted/u).getByRole('button', { name: /^src\/app\.ts/u })).toBeVisible();
  // Tab order: Diff tab, close, +, hide, the tab panel, Refresh, the section toggle, Commit…, then the files.
  const focusedName = () => page.evaluate(() => {
    const element = document.activeElement as HTMLElement | null;
    if (element?.getAttribute('role') === 'tabpanel') return 'tab panel';
    return element?.getAttribute('aria-label') ?? element?.textContent?.trim() ?? '';
  });
  const names: string[] = [];
  for (let index = 0; index < 8; index++) {
    await page.keyboard.press('Tab');
    names.push(await focusedName());
  }
  expect(names).toEqual(['Close Diff', 'New terminal', 'Close panel', 'tab panel', 'Refresh diff', 'Uncommitted3 files', 'Commit…', 'src/app.ts, modified, 2 added, 1 removed']);
  await page.keyboard.press('Enter');
  await expect(section(page, /^Uncommitted/u).getByRole('region', { name: 'Changes in src/app.ts' })).toBeVisible();
  await page.keyboard.press('Shift+Tab');
  await page.keyboard.press('Enter');
  await expect(page.getByRole('textbox', { name: 'Commit message' })).toBeFocused();
  // Esc closes the commit box only, and gives focus back to Commit….
  await page.keyboard.press('Escape');
  await expect(page.getByRole('group', { name: 'Commit all changes' })).toHaveCount(0);
  await expect(diffPanel(page).getByRole('button', { name: 'Commit…' })).toBeFocused();
  await page.keyboard.press('Enter');
  await page.keyboard.type('Typed with the keyboard');
  await page.keyboard.press('Control+Enter');
  await expect(diffPanel(page).getByRole('button', { name: 'Publish feature to origin' })).toBeFocused();
  expect((await git(page)).calls.filter(([name]) => name === 'commit')).toEqual([['commit', LOCAL_ID, 'Typed with the keyboard']]);
  await page.keyboard.press('Enter');
  await expect(diffPanel(page).getByText('Pushed to origin/feature.')).toBeVisible();
});

test('layout at 850 × 560 (sheet) and 1280 × 800, and a long title truncates beside the header controls', async ({ page }) => {
  // Two layouts, screenshots and a long title: slow when the whole suite runs in parallel.
  test.slow();
  await openApp(page, 'changes', { width: 850, height: 560 }, 'A very long session title that would run under the host and folder controls in the header');
  await openDiff(page);
  await section(page, /^Uncommitted/u).getByRole('button', { name: /^src\/app\.ts/u }).click();
  await diffPanel(page).getByRole('button', { name: 'Commit…' }).click();
  await page.keyboard.type('Use three for b');
  await expect(page.locator('.side-panel')).toHaveClass(/is-sheet/u);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(850);
  await page.screenshot({ path: `review/diff-850x560-${process.platform}.png`, caret: 'hide' });

  await page.setViewportSize({ width: 1280, height: 800 });
  await expect(page.locator('.side-panel')).not.toHaveClass(/is-sheet/u);
  await page.getByRole('separator', { name: 'Side panel width' }).focus();
  await page.keyboard.press('End');
  const geometry = await page.evaluate(() => {
    // J: the title is a button (click to rename) inside the heading; it is what truncates.
    const title = document.querySelector('.session-heading h1 .session-title') as HTMLElement;
    // The header controls, not just their box: content that overflowed the box would overlap.
    const controls = [...document.querySelector('.session-header .context')!.children].map((child) => child.getBoundingClientRect().left);
    return { titleRight: title.getBoundingClientRect().right, contextLeft: Math.min(...controls), truncated: title.scrollWidth > title.clientWidth, ellipsis: getComputedStyle(title).textOverflow };
  });
  expect(geometry.titleRight).toBeLessThanOrEqual(geometry.contextLeft);
  expect(geometry.truncated).toBe(true);
  expect(geometry.ellipsis).toBe('ellipsis');
  await page.getByRole('separator', { name: 'Side panel width' }).press('Home');
  await page.getByRole('textbox', { name: 'Commit message' }).focus();
  await page.screenshot({ path: `review/diff-1280x800-${process.platform}.png`, caret: 'hide' });
});

test('Let AI write it fills the box, the edited text is what gets committed', async ({ page }) => {
  await openApp(page, 'changes', undefined, undefined, true);
  await openDiff(page);
  await diffPanel(page).getByRole('button', { name: 'Commit…' }).click();
  const box = diffPanel(page).getByRole('group', { name: 'Commit all changes' });
  const message = box.getByRole('textbox', { name: 'Commit message' });
  await setGit(page, { aiDelayMs: 300 });
  await box.getByRole('button', { name: 'Let AI write it' }).click();
  // While Pi writes: the button says so, the box is read-only and Cancel is offered.
  await expect(box.getByRole('button', { name: 'Writing…' })).toBeDisabled();
  await expect(message).toHaveAttribute('readonly', '');
  await expect(box.getByRole('button', { name: 'Cancel' }).first()).toBeVisible();
  await expect(message).toHaveValue('feat: add the AI-written change\n\nExplain why.');
  await expect(message).toBeFocused();
  await expect(message).not.toHaveAttribute('readonly', '');
  await expect(box.getByRole('button', { name: 'Writing…' })).toHaveCount(0);
  const calls = (await git(page)).calls.filter(([name]) => name === 'commitMessage');
  expect(calls).toHaveLength(1);
  expect(calls[0][1]).toBe(LOCAL_ID);
  expect(calls[0][2]).toMatch(/^[0-9a-f-]{36}$/u);
  // The user edits the message before committing.
  await message.fill('feat: add the change, edited\n\nExplain why, by hand.');
  await box.getByRole('button', { name: 'Commit', exact: true }).click();
  await expect(box).toHaveCount(0);
  expect((await git(page)).calls.filter(([name]) => name === 'commit')).toEqual([['commit', LOCAL_ID, 'feat: add the change, edited\n\nExplain why, by hand.']]);
});

test('Let AI write it can be cancelled, and a failure leaves the box empty with a short message', async ({ page }) => {
  await openApp(page, 'changes', undefined, undefined, true);
  await openDiff(page);
  await diffPanel(page).getByRole('button', { name: 'Commit…' }).click();
  const box = diffPanel(page).getByRole('group', { name: 'Commit all changes' });
  const message = box.getByRole('textbox', { name: 'Commit message' });
  const write = box.getByRole('button', { name: 'Let AI write it' });

  await setGit(page, { aiDelayMs: 10_000 });
  await write.click();
  await expect(box.getByRole('button', { name: 'Writing…' })).toBeVisible();
  // The first Cancel is the one beside "Writing…"; the second closes the box.
  await box.getByRole('button', { name: 'Cancel' }).first().click();
  await expect(write).toBeEnabled();
  await expect(message).toHaveValue('');
  await expect(diffPanel(page).getByRole('alert')).toHaveCount(0);
  const state = await git(page);
  const requestId = state.calls.find(([name]) => name === 'commitMessage')?.[2];
  expect(state.cancelled).toEqual([requestId]);

  await setGit(page, { aiDelayMs: 20, aiError: 'Pi could not write a message. Check the model’s sign-in and try again.\nprovider: long detail that is not shown' });
  await write.click();
  await expect(diffPanel(page).getByRole('alert')).toHaveText('Pi could not write a message. Check the model’s sign-in and try again.');
  await expect(message).toHaveValue('');
  await expect(box.getByRole('button', { name: 'Commit', exact: true })).toBeDisabled();
  await expect(write).toBeEnabled();

  // Closing the box while Pi writes cancels the request too.
  await setGit(page, { aiDelayMs: 10_000, aiError: '' });
  await write.click();
  await expect(box.getByRole('button', { name: 'Writing…' })).toBeVisible();
  await message.press('Escape');
  await expect(box).toHaveCount(0);
  await expect.poll(async () => (await git(page)).cancelled.length).toBe(2);
});

test('T5.4/T6: a remote session\'s AI message is asked for by session ID (Pi on the host writes it)', async ({ page }) => {
  await openApp(page, 'changes', undefined, undefined, true);
  await selectSession(page, 'Remote project');
  await openDiff(page);
  await diffPanel(page).getByRole('button', { name: 'Commit…' }).click();
  await diffPanel(page).getByRole('button', { name: 'Let AI write it' }).click();
  await expect.poll(async () => (await git(page)).calls.find(([name]) => name === 'commitMessage')?.[1]).toBe(REMOTE_ID);
  await expect(diffPanel(page).getByRole('textbox', { name: 'Commit message' })).not.toHaveValue('');
});
