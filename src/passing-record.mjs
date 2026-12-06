import { randomUUID } from 'node:crypto';
import { constants, readFileSync, renameSync } from 'node:fs';
import { link, open, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

export function validPass(record) {
  return record?.passed === true && typeof record.key === 'string' && /^[a-f0-9]{64}$/.test(record.key) &&
    (record.passedAt === undefined || (Number.isSafeInteger(record.passedAt) && record.passedAt >= 0));
}

// Existing passes can have independent writers in different processes. SQLite
// holds the OS lock only across comparison and atomic replacement; process death
// releases it. Cache hits and first publications need no lock.
async function replacePass(filename, temporary, value, signal, publish) {
  const lock = join(dirname(filename), '.publication-lock.sqlite');
  const handle = await open(lock, constants.O_RDWR | constants.O_CREAT | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
  try {
    if (!(await handle.stat()).isFile()) throw new Error('Cache publication lock requires a regular file');
  } finally { await handle.close(); }
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(lock, { timeout: 0 });
  try {
    const deadline = performance.now() + 5000;
    while (true) {
      signal.throwIfAborted();
      try { db.exec('BEGIN IMMEDIATE'); break; }
      catch (error) {
        if (error.errcode !== 5 || performance.now() >= deadline) throw error;
        await delay(10, undefined, { signal });
      }
    }
    if (!publish()) return;
    let current;
    try { current = JSON.parse(readFileSync(filename, 'utf8')); }
    catch (error) { if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error; }
    if (validPass(current) &&
        (current.passedAt > value.passedAt || (current.passedAt === value.passedAt && current.key > value.key))) return;
    renameSync(temporary, filename);
  } finally {
    // Closing rolls back the read-only transaction, including after errors.
    db.close();
  }
}

export async function savePassingRecord(filename, value, signal, publish) {
  const temporary = `${filename}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, JSON.stringify(value), { mode: 0o600, flag: 'wx' });
    signal.throwIfAborted();
    if (!publish()) return;
    // link creates only when absent, so a concurrent first winner cannot be overwritten.
    try { await link(temporary, filename); }
    catch (error) {
      if (!['EEXIST', 'EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS'].includes(error.code)) throw error;
      await replacePass(filename, temporary, value, signal, publish);
    }
  } finally { await rm(temporary, { force: true }); }
}
