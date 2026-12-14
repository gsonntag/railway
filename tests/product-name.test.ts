// The product name lives in package.json's productName and nowhere else: the renderer reads it
// through src/product.ts, the main process, runner and relay through product.cjs (the relay
// bundle gets it baked in by scripts/build-relay.cjs). A rename is a one-line change there.
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, relative } from 'node:path';
import { test } from 'node:test';
import ts from 'typescript';

const root = join(import.meta.dirname, '..');
const require = createRequire(import.meta.url);
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));

test('PRODUCT_NAME matches package.json productName everywhere it is read', async () => {
  assert.equal(typeof pkg.productName, 'string');
  const { PRODUCT_NAME } = await import('../src/product');
  assert.equal(PRODUCT_NAME, pkg.productName, 'src/product.ts');
  assert.equal(require('../product.cjs').PRODUCT_NAME, pkg.productName, 'product.cjs');
  const forge = require('../forge.config.cjs');
  assert.equal(forge.packagerConfig.name, pkg.productName, 'forge packagerConfig.name');
  // The relay runs on hosts without package.json: its bundle carries the name.
  const { buildRelay } = require('../scripts/build-relay.cjs');
  const relay = buildRelay({ version: '0.0.0-test' }).source;
  assert.ok(relay.includes(`"product.cjs": function (module) {\nmodule.exports = { PRODUCT_NAME: ${JSON.stringify(pkg.productName)} };`), 'relay bundle product module');
  // The page title comes from the same name (vite.config.ts fills it in).
  assert.match(readFileSync(join(root, 'index.html'), 'utf8'), /<title>%PRODUCT_NAME%<\/title>/u);
});

// Source files whose strings reach users: the renderer, the main process, the runner and relay.
function sources() {
  const files: string[] = [];
  const add = (dir: string, pattern: RegExp) => {
    for (const name of readdirSync(join(root, dir))) {
      if (pattern.test(name) && !/\.test\.|^smoke/u.test(name)) files.push(join(root, dir, name));
    }
  };
  add('src', /\.tsx?$/u);
  add('electron', /\.cjs$/u);
  add('runner', /\.cjs$/u);
  add('relay', /\.cjs$/u);
  files.push(join(root, 'scripts', 'build-relay.cjs'));
  return files;
}

// "Railyard" as a word in a string, template or JSX text. Identifiers that must not change are
// lowercase (railyard-relay, ~/.railyard, railyard://, railyard-preview) or upper case
// (RAILYARD_*), so they never match; code names such as RailyardHost or removeRailyard aren't
// strings. Shell script text sent to hosts holds only comments with the name (not shown).
const NAME = /\bRailyard\b/u;
const ALLOWED: Array<{ file: string; text: RegExp; why: string }> = [
  { file: 'electron/main.cjs', text: /^Railyard$/u, why: 'USER_DATA_FOLDER, the user data folder name, which must not change' },
  { file: 'scripts/build-relay.cjs', text: /^#!\/usr\/bin\/env node\n\/\/ Railyard relay /u, why: 'a comment at the top of the generated relay file' },
];

function literalsWithName(file: string) {
  const text = readFileSync(file, 'utf8');
  const kind = file.endsWith('.tsx') ? ts.ScriptKind.TSX : file.endsWith('.ts') ? ts.ScriptKind.TS : ts.ScriptKind.JS;
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, kind);
  const found: Array<{ line: number; text: string }> = [];
  const visit = (node: ts.Node) => {
    if (ts.isStringLiteralLike(node) || ts.isTemplateLiteralToken(node) || ts.isJsxText(node)) {
      const value = node.getText(source);
      if (NAME.test(value)) found.push({ line: source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1, text: (node as ts.LiteralLikeNode).text ?? value });
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

test('no user-visible string spells out the product name instead of using PRODUCT_NAME', () => {
  const offenders: string[] = [];
  for (const file of sources()) {
    const name = relative(root, file);
    for (const hit of literalsWithName(file)) {
      if (ALLOWED.some((entry) => entry.file === name && entry.text.test(hit.text))) continue;
      offenders.push(`${name}:${hit.line}: ${hit.text.slice(0, 100)}`);
    }
  }
  assert.deepEqual(offenders, []);
});

test('the scan finds the name in strings, templates and JSX text, not in comments or code names', () => {
  const sample = join(root, 'tests', 'fixtures', 'product-name-sample.tsx');
  const lines = literalsWithName(sample).map((hit) => hit.line);
  assert.deepEqual(lines, [4, 5, 6, 7]);
});
