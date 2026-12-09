import assert from 'node:assert/strict';
import path from 'node:path';
import { syncBuiltinESMExports } from 'node:module';
import test from 'node:test';
import { inputExclusions } from '../src/input-exclusions.mjs';

test('POSIX basename rules skip an implausible match and retain native glob semantics', { skip: process.platform === 'win32' }, t => {
  const matchesGlob = path.matchesGlob;
  const matcher = t.mock.method(path, 'matchesGlob', (name, pattern) => matchesGlob(name, pattern));
  syncBuiltinESMExports();
  t.after(() => { matcher.mock.restore(); syncBuiltinESMExports(); });
  const root = path.resolve('project');
  const exclude = patterns => inputExclusions({ root, cacheDirectory: path.join(root, '.cache'), ignore: patterns }, new Map());

  const readme = '**/[Rr][Ee][Aa][Dd][Mm][Ee]';
  assert.equal(exclude([readme])(path.join(root, '.venv/data/library.so')), false);
  assert.equal(matcher.mock.callCount(), 0);
  assert.equal(exclude([readme])(path.join(root, '.venv/data/ReAdMe')), matchesGlob('.venv/data/ReAdMe', readme));
  assert.equal(matcher.mock.callCount(), 1);

  const scoped = '.venv/**/[Rr][Ee][Aa][Dd][Mm][Ee]';
  assert.equal(exclude([scoped])(path.join(root, '.venv/data/library.so')), false);
  assert.equal(matcher.mock.callCount(), 1);

  const names = ['README', 'reAdme', 'ReadMe.txt', 'README/data', '.venv/lib/a.Md', '.md', 'md',
    'deep/café.md', 'README.MD', 'release.tar', 'rst/a.RST', 'deep/é', 'name[xyz]', '.hidden', '.env',
    '.venv/README', '.venv/data/ReAdMe', '.VENV/README', '.venv/data/readme.old'];
  for (const pattern of [readme, scoped, '.venv/**/readme', '.venv/**/*.[mM][dD]', '**/*.[mM][dD]',
    '**/[Rr][Ee][Aa][Dd][Mm][Ee].txt', '**/*.MD', '**/{README,license}', '**/[a-z].md',
    '**/!(README)', '**/name\\[xyz\\]', '**/.env.*', '**/*.[ax]d']) {
    const excluded = exclude([pattern]);
    for (const name of names) assert.equal(excluded(path.join(root, name)), matchesGlob(name, pattern), `${name} against ${pattern}`);
  }
});

test('a trailing newline in a basename glob remains literal on POSIX', { skip: process.platform === 'win32' }, () => {
  const root = path.resolve('project');
  const excluded = inputExclusions({ root, cacheDirectory: path.join(root, '.cache'), ignore: ['**/[Aa]\n'] }, new Map());
  assert.equal(excluded(path.join(root, 'A\n')), true);
  assert.equal(excluded(path.join(root, 'A')), false);
});
