import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { cleanSessionName } from '../src/session-name';

const { cleanSessionName: relayClean } = createRequire(import.meta.url)('../relay/protocol.cjs') as { cleanSessionName: (value: string) => string | undefined };

test('J: the window cleans a session name exactly as main and the relay do', () => {
  const samples = [' Release\nnotes ', 'A\r\n\tB', 'bell\u0007 and ‮flip', '   ', '\n', 'x'.repeat(250), `${'x'.repeat(199)}😀`, `${'y'.repeat(198)}😀z`, 'Ünïcödé 名前', ' trailing  '];
  for (const sample of samples) assert.equal(cleanSessionName(sample), relayClean(sample) ?? '', JSON.stringify(sample));
  assert.equal(cleanSessionName(' Release\nnotes '), 'Release notes');
  assert.equal(cleanSessionName('x'.repeat(250)).length, 200);
});
