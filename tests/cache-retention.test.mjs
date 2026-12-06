import assert from 'node:assert/strict';
import fs, { readFile, readdir, stat, writeFile } from 'node:fs/promises';
import { once } from 'node:events';
import { DatabaseSync } from 'node:sqlite';
import { spawn, spawnSync } from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import test from 'node:test';
import { cacheKey, cacheRecordName, runCachedUnits, runTests } from '../src/index.mjs';
import { passingRecordNames, put, temporary } from './helpers.mjs';

async function fixture(t) {
  const directory = await temporary(t);
  const inputs = { common: 'runtime-a', units: { first: 'source-a' } };
  let calls = 0;
  return { directory, inputs, calls: () => calls, options: {
    cacheDirectory: directory, suite: 'variants', workers: 1, logger: null,
    units: [{ id: 'first', command: ['test', 'first'] }],
    snapshot: () => inputs, execute: () => { calls++; return 0; },
  } };
}

for (const kind of ['source', 'runtime']) test(`keeps only the latest passing ${kind} fingerprint`, async t => {
  const f = await fixture(t);
  const name = cacheRecordName('variants', 'first');
  const file = join(f.directory, name);
  assert.equal(cacheRecordName('variants', 'first', cacheKey(f.inputs, 'first')), name);
  const change = version => {
    if (kind === 'source') f.inputs.units.first = version;
    else f.inputs.common = version;
  };
  change('A');
  await runCachedUnits(f.options);
  assert.deepEqual(await passingRecordNames(f.directory), [name]);
  const first = await readFile(file, 'utf8');
  const { passedAt } = JSON.parse(first);
  assert.ok(Number.isSafeInteger(passedAt) && passedAt > 0 && passedAt <= Date.now());
  assert.equal((await runCachedUnits(f.options)).cached, 1);
  assert.equal(await readFile(file, 'utf8'), first);
  change('B');
  assert.equal((await runCachedUnits(f.options)).passed, 1);
  assert.equal(JSON.parse(await readFile(file)).key, cacheKey(f.inputs, 'first'));
  change('A');
  assert.equal((await runCachedUnits(f.options)).passed, 1);
  assert.deepEqual(await passingRecordNames(f.directory), [name]);
  assert.equal(f.calls(), 3);
});

test('a timestamp-free pass reuses its matching inputs and survives later unsuccessful attempts', async t => {
  const f = await fixture(t), name = cacheRecordName('variants', 'first');
  const previous = JSON.stringify({ key: cacheKey(f.inputs, 'first'), passed: true });
  await writeFile(join(f.directory, name), previous);
  assert.equal((await runCachedUnits(f.options)).cached, 1);
  f.inputs.units.first = 'changed';
  assert.equal((await runCachedUnits({ ...f.options, execute: () => 1 })).failed, 1);
  assert.equal((await runCachedUnits({ ...f.options, execute: () => {
    f.inputs.common = 'changed during execution'; return 0;
  } })).inputsChanged, true);
  assert.deepEqual(await passingRecordNames(f.directory), [name]);
  assert.equal(await readFile(join(f.directory, name), 'utf8'), previous);
});

test('malformed pass keys and timestamps are repaired even when hard links are unavailable', async t => {
  const f = await fixture(t), file = join(f.directory, cacheRecordName('variants', 'first'));
  const key = cacheKey(f.inputs, 'first');
  t.mock.method(fs, 'link', async () => { throw Object.assign(new Error('hard links unavailable'), { code: 'ENOTSUP' }); });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  assert.equal((await runCachedUnits(f.options)).passed, 1);
  for (const invalid of [
    { key: 'malformed', passedAt: Number.MAX_SAFE_INTEGER },
    { key, passedAt: null }, { key, passedAt: -1 }, { key, passedAt: '200' },
    { key, passedAt: Number.MAX_SAFE_INTEGER + 1 },
  ]) {
    await writeFile(file, JSON.stringify({ ...invalid, passed: true }));
    assert.equal((await runCachedUnits(f.options)).passed, 1);
    const repaired = JSON.parse(await readFile(file));
    assert.equal(repaired.key, key);
    assert.ok(Number.isSafeInteger(repaired.passedAt) && repaired.passedAt > 0);
  }
});

test('a cancelled artifact restoration cannot delete a newer pass from another invocation', async t => {
  const f = await fixture(t), artifact = await put(await temporary(t), 'coverage', 'evidence');
  const entered = Promise.withResolvers(), release = Promise.withResolvers(), controller = new AbortController();
  const options = { ...f.options, restoreEvidence: () => true, saveEvidence: () => ({ files: [artifact] }) };
  await runCachedUnits(options);
  const old = runCachedUnits({ ...options, signal: controller.signal, restoreEvidence: async () => {
    entered.resolve(); await release.promise; throw new Error('cancelled restoration');
  } });
  const rejected = assert.rejects(old);
  try {
    await entered.promise;
    f.inputs.units.first = 'new';
    assert.equal((await runCachedUnits(options)).passed, 1);
    controller.abort(); release.resolve();
    await rejected;
    assert.equal((await runCachedUnits(options)).cached, 1);
    assert.deepEqual(await passingRecordNames(f.directory), [cacheRecordName('variants', 'first')]);
  } finally { controller.abort(); release.resolve(); await rejected; }
});

test('an earlier verified pass cannot overwrite a newer process publication', { timeout: 10000 }, async t => {
  const f = await fixture(t), paused = Promise.withResolvers(), release = Promise.withResolvers();
  const write = fs.writeFile;
  t.mock.method(fs, 'writeFile', async (path, contents, ...args) => {
    if (path.endsWith('.tmp') && JSON.parse(contents).passed) {
      paused.resolve();
      await release.promise;
    }
    return write(path, contents, ...args);
  });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  const earlier = runCachedUnits(f.options);
  try {
    await paused.promise;
    const worker = spawnSync(process.execPath, ['--input-type=module', '-e', `
      import { runCachedUnits } from ${JSON.stringify(new URL('../src/index.mjs', import.meta.url).href)};
      await runCachedUnits({ cacheDirectory: process.argv[1], suite: 'variants', workers: 1, logger: null,
        units: [{id:'first', identity:'test'}], snapshot: () => ({common:'runtime-a', units:{first:'newer'}}),
        execute: () => 0 });
    `, f.directory], { encoding: 'utf8', timeout: 5000 });
    assert.equal(worker.status, 0, worker.stderr);
    release.resolve();
    await earlier;
    f.inputs.units.first = 'newer';
    assert.equal((await runCachedUnits(f.options)).cached, 1);
  } finally { release.resolve(); await earlier; }
});

test('a blocked publisher cancels promptly and a crashed lock owner releases future publications', { timeout: 10000 }, async t => {
  const f = await fixture(t), lock = join(f.directory, '.publication-lock.sqlite');
  const file = join(f.directory, cacheRecordName('variants', 'first'));
  await runCachedUnits(f.options);
  f.inputs.common = 'second';
  await runCachedUnits(f.options);
  const previous = await readFile(file, 'utf8');
  if (process.platform !== 'win32') assert.equal((await stat(lock)).mode & 0o777, 0o600);
  const child = spawn(process.execPath, ['--input-type=module', '-e', `
    import { DatabaseSync } from 'node:sqlite';
    const db = new DatabaseSync(process.argv[1]); db.exec('BEGIN IMMEDIATE');
    process.send('locked'); setInterval(() => {}, 1000);
  `, lock], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
  const exited = once(child, 'exit'), blocked = Promise.withResolvers();
  const exec = DatabaseSync.prototype.exec;
  t.mock.method(DatabaseSync.prototype, 'exec', function (sql) {
    try { return exec.call(this, sql); }
    catch (error) { if (error.errcode === 5) blocked.resolve(); throw error; }
  });
  const controller = new AbortController();
  try {
    await Promise.race([once(child, 'message'), exited.then(() => { throw new Error('Lock holder exited before acquisition'); })]);
    f.inputs.common = 'third';
    const pending = runCachedUnits({ ...f.options, signal: controller.signal });
    const rejected = assert.rejects(pending, { name: 'AbortError' });
    await Promise.race([blocked.promise, pending.then(() => { throw new Error('Contended publication did not wait'); })]);
    controller.abort();
    await rejected;
    assert.equal(await readFile(file, 'utf8'), previous);
  } finally { controller.abort(); child.kill('SIGKILL'); await exited; }
  assert.equal((await runCachedUnits(f.options)).passed, 1);
  assert.equal(JSON.parse(await readFile(file)).key, cacheKey(f.inputs, 'first'));
  assert.equal((await readdir(f.directory)).some(name => name.endsWith('.tmp')), false);
});

test('standalone runTests replaces the same owner and reruns after input reversion', async t => {
  const root = await temporary(t), id = 'test/owner.test.mjs';
  await put(root, id, '');
  const source = await put(root, 'source', 'A');
  const options = { root, suite: 'component', inputs: ['source'], workers: 1, coverage: false,
    logger: false, setup: () => ({ execute: () => 0 }) };
  for (const value of ['A', 'B', 'A']) {
    await writeFile(source, value);
    assert.equal((await runTests(options)).passed, 1);
    assert.equal((await runTests(options)).cached, 1);
  }
  assert.deepEqual(await passingRecordNames(join(root, '.test-cache/project-checks')), [cacheRecordName('component', id)]);
});

test('resolves the fingerprint before selecting a lazily prepared record', async t => {
  const f = await fixture(t);
  await runCachedUnits(f.options);
  const value = { common: f.inputs.common, units: {} };
  const result = await runCachedUnits(f.options, { initialSnapshot: {
    value, files: new Set(['first']), unit: async id => { value.units[id] = f.inputs.units[id]; },
  } });
  assert.equal(result.cached, 1);
  assert.equal(f.calls(), 1);
});
