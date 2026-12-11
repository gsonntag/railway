import assert from 'node:assert/strict';
import { test } from 'node:test';
import { activeTurn, folderLabel, groupSessions, initialWorkspace, primary, reducer } from '../src/state';
import type { Action } from '../src/state';

function setup() {
  let state = initialWorkspace();
  const dispatch = (...actions: Action[]) => { for (const action of actions) state = reducer(state, action); };
  const get = (id: string) => state.sessions.find((session) => session.id === id)!;
  const folders = (id: string, ...paths: string[]) => {
    for (const value of paths) dispatch({ type: 'pathInput', id, value }, { type: 'addFolder', id });
  };
  return { dispatch, get, folders, state: () => state };
}

test('defaults to Local, resets explicit folders and path entry on retarget, and binds only after a nonblank send', () => {
  const { dispatch, get, folders } = setup();
  const id = 'draft';
  dispatch({ type: 'new', id }, { type: 'draft', id, value: '  \n ' }, { type: 'send', id, turnId: 'ignored' });
  assert.equal(get(id).runnerId, 'local');
  assert.deepEqual(get(id).turns, []);
  dispatch({ type: 'draft', id, value: ' original draft ' });
  folders(id, '  /one/relay  ');
  assert.equal(primary(get(id)), '/one/relay');
  dispatch({ type: 'pathInput', id, value: '/unfinished' }, { type: 'target', id, runnerId: 'build' });
  assert.equal(get(id).runnerId, 'build');
  assert.equal(get(id).draft, ' original draft ');
  assert.equal(get(id).pathInput, '');
  assert.deepEqual(get(id).folders, []);
  dispatch({ type: 'send', id, turnId: 'accepted' }, { type: 'target', id, runnerId: 'studio' });
  assert.equal(get(id).runnerId, 'build');
  assert.equal(get(id).turns[0].prompt, 'original draft');
  assert.equal(get(id).draft, '');
});

test('groups once by runner ID and primary full path, and promotes or falls back without changing the selected chat', () => {
  const { dispatch, get, folders, state } = setup();
  for (const [id, path] of [['first', '/one/relay'], ['second', '/two/relay'], ['elsewhere', '/one/relay']]) {
    dispatch({ type: 'new', id });
    if (id === 'elsewhere') dispatch({ type: 'target', id, runnerId: 'studio' });
    folders(id, path, '/extra', '/extra');
    assert.equal(get(id).folders.length, 2);
  }
  const grouped = groupSessions(state().sessions);
  assert.deepEqual(grouped.get('local')!.get('/one/relay')?.map(({ id }) => id), ['first']);
  assert.deepEqual(grouped.get('local')!.get('/two/relay')?.map(({ id }) => id), ['second']);
  assert.equal(folderLabel('/one/relay'), folderLabel('/two/relay'));
  assert.deepEqual(grouped.get('studio')!.get('/one/relay')?.map(({ id }) => id), ['elsewhere']);
  assert.equal(grouped.get('local')!.has('/extra'), false);
  const id = 'first';
  dispatch({ type: 'select', id }, { type: 'draft', id, value: 'keep this chat' }, { type: 'send', id, turnId: 'my-turn' },
    { type: 'draft', id, value: 'keep this draft too' }, { type: 'removeFolder', id, path: '/one/relay' });
  assert.equal(primary(get(id)), '/extra');
  dispatch({ type: 'removeFolder', id, path: '/extra' });
  assert.equal(primary(get(id)), '~/');
  assert.ok(groupSessions(state().sessions).get('local')!.get('~/')!.some((session) => session.id === id));
  assert.equal(state().selectedId, id);
  assert.equal(get(id).turns[0].prompt, 'keep this chat');
  assert.equal(get(id).draft, 'keep this draft too');
});

test('routes replies to the originating session and turn; model and effort are snapshotted per accepted send', () => {
  const { dispatch, get, state } = setup();
  const id = 'origin';
  dispatch({ type: 'new', id }, { type: 'draft', id, value: 'first' }, { type: 'send', id, turnId: 'one' },
    { type: 'model', id, value: 'Railyard Pro' }, { type: 'effort', id, value: 'Deep' },
    { type: 'draft', id, value: 'second' }, { type: 'send', id, turnId: 'two' }, { type: 'draft', id, value: 'next draft' },
    { type: 'new', id: 'other' }, { type: 'draft', id: 'other', value: 'other draft' }, { type: 'finish', id, turnId: 'two' });
  assert.equal(state().selectedId, 'other');
  assert.deepEqual(get('other').turns, []);
  assert.equal(get('other').draft, 'other draft');
  assert.equal(get('other').model, 'Railyard Small');
  assert.equal(get(id).draft, 'next draft');
  const [first, second] = get(id).turns;
  assert.equal(first.reply, null);
  assert.deepEqual([first.model, first.effort], ['Railyard Small', 'Balanced']);
  assert.deepEqual([second.model, second.effort], ['Railyard Pro', 'Deep']);
  assert.equal(second.delivery, 'steer');
  assert.equal(second.reply, null);
  assert.equal(activeTurn(get(id))?.id, 'one');
  dispatch({ type: 'finish', id, turnId: 'one' });
  assert.equal(get(id).turns[0].reply?.[1], '“first”');
  assert.equal(activeTurn(get(id))?.id, 'two');
  dispatch({ type: 'finish', id, turnId: 'two' });
  assert.equal(get(id).turns[1].reply?.[1], '“second”');
});

test('holds queued prompts until a turn finishes and delivers them FIFO behind immediate steering', () => {
  const { dispatch, get } = setup();
  const id = 'test-queue';
  dispatch({ type: 'new', id }, { type: 'draft', id, value: 'initial' }, { type: 'send', id, turnId: 'initial' },
    { type: 'model', id, value: 'Railyard Pro' }, { type: 'draft', id, value: 'first queued' }, { type: 'queue', id, turnId: 'first-queued' },
    { type: 'model', id, value: 'Railyard Small' }, { type: 'effort', id, value: 'Deep' },
    { type: 'draft', id, value: 'second queued' }, { type: 'queue', id, turnId: 'second-queued' },
    { type: 'draft', id, value: 'steering' }, { type: 'send', id, turnId: 'steering' });
  assert.equal(get(id).draft, '');
  assert.deepEqual(get(id).turns.map((turn) => turn.id), ['initial', 'steering']);
  assert.equal(activeTurn(get(id))?.id, 'initial');
  assert.deepEqual(get(id).queue.map((turn) => turn.id), ['first-queued', 'second-queued']);
  dispatch({ type: 'finish', id, turnId: 'initial' });
  assert.equal(get(id).turns[0].reply?.[1], '“initial”');
  assert.equal(activeTurn(get(id))?.id, 'steering');
  assert.equal(get(id).turns.length, 2);
  assert.deepEqual(get(id).queue.map((turn) => turn.id), ['first-queued', 'second-queued']);
  dispatch({ type: 'finish', id, turnId: 'steering' });
  assert.equal(activeTurn(get(id))?.id, 'first-queued');
  assert.equal(get(id).turns[2].model, 'Railyard Pro');
  assert.equal(get(id).turns[2].effort, 'Balanced');
  assert.deepEqual(get(id).queue.map((turn) => turn.id), ['second-queued']);
  dispatch({ type: 'finish', id, turnId: 'first-queued' });
  assert.equal(activeTurn(get(id))?.id, 'second-queued');
  assert.equal(get(id).queue.length, 0);
});
