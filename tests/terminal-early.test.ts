// The terminal tab's buffer for output that arrives before its open() reply (terminal-early.ts).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { EarlyOutput } from '../src/terminal-early';

test('output for a terminal not yet claimed is kept, then handed over once', () => {
  const early = new EarlyOutput();
  assert.equal(early.add('t1', 'prompt$ ', 0), true);
  assert.equal(early.add('t1', 'more', 1), true);
  assert.deepEqual(early.take('t1', 2), ['prompt$ ', 'more']);
  assert.deepEqual(early.take('t1', 3), []);
  assert.equal(early.size, 0);
});

test('output for a closed terminal is dropped, not kept forever', () => {
  const early = new EarlyOutput();
  early.add('t1', 'before close', 0);
  early.closed('t1');
  assert.equal(early.size, 0);
  for (let index = 0; index < 1000; index++) assert.equal(early.add('t1', 'late output', index), false);
  assert.equal(early.size, 0);
  assert.deepEqual(early.take('t1', 2000), []);
});

test('the buffer is bounded: per terminal, in terminals, in closed IDs, and in time', () => {
  const early = new EarlyOutput({ maxTerminals: 4, maxChars: 100, maxClosed: 3, ttlMs: 1000 });
  for (let index = 0; index < 10; index++) early.add(`t${index}`, 'x', index);
  assert.equal(early.size, 4, 'only the newest terminals are kept');
  assert.deepEqual(early.take('t9', 20), ['x']);
  assert.deepEqual(early.take('t0', 20), []);
  early.add('big', 'y'.repeat(60), 30);
  early.add('big', 'y'.repeat(60), 31);
  assert.deepEqual(early.take('big', 32).join('').length, 60, 'a terminal keeps at most maxChars');
  early.add('old', 'z', 100);
  assert.deepEqual(early.take('old', 1200), [], 'output older than ttlMs is dropped');
  for (const id of ['c1', 'c2', 'c3', 'c4']) early.closed(id);
  assert.equal(early.closedCount, 3);
  assert.equal(early.add('c1', 'reused', 2000), true, 'the oldest closed ID is forgotten');
  assert.equal(early.add('c4', 'late', 2000), false);
});

test('an exit before the claim is kept with the output and handed over once', () => {
  const early = new EarlyOutput<{ exitCode: number }>();
  early.add('t1', 'cannot start', 0);
  assert.equal(early.exit('t1', { exitCode: 2 }, 1), true);
  assert.equal(early.add('t1', 'after exit', 2), false);
  assert.deepEqual(early.claim('t1', 3), { chunks: ['cannot start'], exit: { exitCode: 2 } });
  assert.deepEqual(early.claim('t1', 4), { chunks: [] });
  early.closed('t2');
  assert.equal(early.exit('t2', { exitCode: 0 }, 5), false, 'a closed terminal keeps no exit');
  assert.equal(early.size, 0);
});
