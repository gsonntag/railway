// K1: the slash list's matching, without a browser.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BUILTIN_COMMANDS, commandQuery, completeCommand, matchCommands, mergeCommands, nextEnabled } from '../src/slash-commands';
import type { SlashEntry } from '../src/slash-commands';

test('K1: only "/name" at the very start of the message is a command query', () => {
  assert.equal(commandQuery('/'), '');
  assert.equal(commandQuery('/comp'), 'comp');
  assert.equal(commandQuery('/skill:pdf'), 'skill:pdf');
  assert.equal(commandQuery('/compact '), null, 'a space ends the name');
  assert.equal(commandQuery(' /compact'), null);
  assert.equal(commandQuery('hello /compact'), null);
  assert.equal(commandQuery('/a\nb'), null);
});

test('K1: matches start with the text first, then contain it; Pi commands never shadow the app\'s', () => {
  const pi: SlashEntry[] = [
    { name: 'skill:pdf-tools', description: '', source: 'skill' },
    { name: 'Compact', description: 'a template', source: 'prompt' },
    { name: 'review', description: '', source: 'prompt' },
    { name: 'review', description: 'again', source: 'extension' },
  ];
  const all = mergeCommands(BUILTIN_COMMANDS, pi);
  assert.deepEqual(all.map(({ name }) => name), [...BUILTIN_COMMANDS.map(({ name }) => name), 'skill:pdf-tools', 'review']);
  assert.deepEqual(matchCommands(all, 'N').map(({ name }) => name), ['name', 'new', 'thinking']);
  assert.deepEqual(matchCommands(all, 'pdf').map(({ name }) => name), ['skill:pdf-tools']);
  assert.equal(matchCommands(all, '').length, all.length);
  assert.equal(completeCommand(all[0]), '/compact ');
});

test('K1: arrows skip entries that need approval and wrap', () => {
  const entries: SlashEntry[] = [
    { name: 'a', description: '', source: 'prompt' },
    { name: 'b', description: '', source: 'prompt', needsApproval: true },
    { name: 'c', description: '', source: 'prompt' },
  ];
  assert.equal(nextEnabled(entries, -1, 1), 0);
  assert.equal(nextEnabled(entries, 0, 1), 2);
  assert.equal(nextEnabled(entries, 2, 1), 0);
  assert.equal(nextEnabled(entries, 0, -1), 2);
  assert.equal(nextEnabled([entries[1]], -1, 1), -1);
});

test('K2: a message that is a command, and the argument completion for /model and /thinking', async () => {
  const { parseCommand, argumentQuery, argumentEntries, BUILTIN_NAMES } = await import('../src/slash-commands');
  assert.deepEqual(parseCommand('/compact  keep the tests \n'), { name: 'compact', args: 'keep the tests' });
  assert.deepEqual(parseCommand('/stats'), { name: 'stats', args: '' });
  assert.deepEqual(parseCommand('/skill:pdf-tools extract a.pdf'), { name: 'skill:pdf-tools', args: 'extract a.pdf' });
  assert.equal(parseCommand('hello /compact'), null);
  assert.equal(parseCommand('/ compact'), null);
  assert.equal(parseCommand('//comment'), null);
  assert.deepEqual([...BUILTIN_NAMES], ['compact', 'model', 'thinking', 'name', 'new', 'stats', 'export', 'copy']);
  assert.deepEqual(argumentQuery('/model te'), { command: 'model', query: 'te' });
  assert.deepEqual(argumentQuery('/thinking '), { command: 'thinking', query: '' });
  assert.equal(argumentQuery('/model a b'), null);
  assert.equal(argumentQuery('/compact x'), null);
  const models = [{ id: 'test/test-model', name: 'Test Model', provider: 'test' }];
  assert.deepEqual(argumentEntries('model', models, [], 'test/test-model').map(({ insert, description }) => [insert, description]), [['/model test/test-model', 'Test Model · test (current)']]);
  assert.deepEqual(argumentEntries('thinking', [], ['low', 'high'], 'high').map(({ insert }) => insert), ['/thinking low', '/thinking high']);
});
