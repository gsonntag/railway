// What a terminal tab does when its process ends (C1, src/terminal-exit.ts).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { exitOutcome } from '../src/terminal-exit';

test('a shell that exits with 0 (exit, Ctrl-D) or dies without a code closes its tab', () => {
  assert.equal(exitOutcome({ exitCode: 0, signal: null }), 'close');
  assert.equal(exitOutcome({ exitCode: null, signal: 'SIGHUP' }), 'close');
  assert.equal(exitOutcome({ exitCode: null, signal: null }), 'close');
  assert.equal(exitOutcome({ exitCode: 0, signal: 9 }), 'close');
});

test('a non-zero exit code keeps the tab, to show the code', () => {
  assert.equal(exitOutcome({ exitCode: 1, signal: null }), 'keep');
  assert.equal(exitOutcome({ exitCode: 130, signal: null }), 'keep');
  assert.equal(exitOutcome({ exitCode: -1, signal: null }), 'keep');
});

test('an assisted fix\'s command tab always keeps its result', () => {
  assert.equal(exitOutcome({ exitCode: 0, signal: null }, true), 'keep');
  assert.equal(exitOutcome({ exitCode: null, signal: 'SIGHUP' }, true), 'keep');
});
