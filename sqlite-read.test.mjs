import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Worker } from 'node:worker_threads';
import { once } from 'node:events';
import { readDatabase, readKeyPages } from './sqlite-read.mjs';
import { createSourceScanner } from './source-scan.mjs';

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-read-test-'));
  const file = path.join(dir, 'source.db'), writer = new DatabaseSync(file);
  writer.exec('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; CREATE TABLE usage(value); INSERT INTO usage VALUES(1)');
  t.after(() => { writer.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  return { file, writer, dir };
}

test('reads committed WAL data with a stable snapshot while the application keeps writing', t => {
  const { file, writer } = fixture(t);
  const before = fs.readFileSync(file);
  const values = readDatabase(file, db => {
    const first = db.prepare('SELECT sum(value) n FROM usage').get().n;
    writer.exec('INSERT INTO usage VALUES(2)');
    const second = db.prepare('SELECT sum(value) n FROM usage').get().n;
    return [first, second];
  });
  assert.deepEqual(values, [1, 1]);
  assert.equal(readDatabase(file, db => db.prepare('SELECT sum(value) n FROM usage').get().n), 3);
  assert.deepEqual(fs.readFileSync(file), before);
  assert.equal(writer.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
});

test('read-only handles reject writes and close even when the callback throws', t => {
  const { file, writer } = fixture(t);
  const before = fs.readFileSync(file + '-wal');
  assert.throws(() => readDatabase(file, db => db.exec('DELETE FROM usage')), /readonly|read.only/i);
  assert.throws(() => readDatabase(file, db => { db.prepare('SELECT * FROM usage').all(); throw new Error('reader failed'); }), /reader failed/);
  assert.deepEqual(fs.readFileSync(file + '-wal'), before);
  assert.equal(writer.prepare('SELECT count(*) n FROM usage').get().n, 1);
  assert.equal(writer.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get().busy, 0);
});

test('missing optional sources create no files; malformed databases report errors', t => {
  const { dir } = fixture(t), absent = path.join(dir, 'absent.db');
  assert.equal(readDatabase(null, () => assert.fail()), null);
  assert.equal(readDatabase(absent, () => assert.fail()), null);
  assert.equal(fs.existsSync(absent), false);
  const broken = path.join(dir, 'broken.db'); fs.writeFileSync(broken, 'not a database');
  assert.throws(() => readDatabase(broken, db => db.prepare('SELECT * FROM usage').all()), /database|file/i);
});

test('exclusive locks have bounded retries and recover after the application releases them', { timeout: 10000 }, async t => {
  const { file, writer } = fixture(t);
  writer.exec('PRAGMA journal_mode=DELETE; BEGIN EXCLUSIVE');
  const start = performance.now();
  assert.throws(() => readDatabase(file, db => db.prepare('SELECT * FROM usage').all(), { attempts: 2, busyTimeoutMs: 10 }), /locked|busy/i);
  assert.ok(performance.now() - start < 1000);
  writer.exec('ROLLBACK');
  const worker = new Worker(`const {parentPort,workerData}=require('node:worker_threads');
    const {DatabaseSync}=require('node:sqlite');const db=new DatabaseSync(workerData);
    db.exec('BEGIN EXCLUSIVE');parentPort.postMessage('locked');
    setTimeout(()=>{db.exec('ROLLBACK');db.close()},80);`, { eval: true, workerData: file });
  t.after(() => worker.terminate());
  await once(worker, 'message');
  assert.equal(readDatabase(file, db => db.prepare('SELECT count(*) n FROM usage').get().n,
    { attempts: 5, busyTimeoutMs: 60 }), 1);
  await once(worker, 'exit');
});

test('Cursor keyset pages release read locks between pages and do not skip boundary keys', t => {
  const { file, writer } = fixture(t);
  writer.exec('CREATE TABLE cursorDiskKV(key TEXT PRIMARY KEY,value TEXT)');
  const put = writer.prepare('INSERT INTO cursorDiskKV VALUES(?,?)');
  for (const key of ['bubbleId:', 'bubbleId:a', 'bubbleId:b', 'bubbleId:c', 'composerData:x']) put.run(key, '{}');
  const pages = readKeyPages(file, 'bubbleId:', 'bubbleId;', 2);
  assert.deepEqual(pages.next().value.map(r => r.key), ['bubbleId:', 'bubbleId:a']);
  assert.equal(writer.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get().busy, 0);
  assert.deepEqual(pages.next().value.map(r => r.key), ['bubbleId:b', 'bubbleId:c']);
  assert.equal(pages.next().done, true);
});

test('failed or disappearing sources keep their last complete result, then recover or clear on valid empty data', () => {
  let value = [{ tokens: 12 }], failure;
  const scan = createSourceScanner([['source', () => { if (failure) throw failure; return value; }]]);
  assert.equal(scan().records[0].tokens, 12);
  failure = new Error('database is locked');
  const failed = scan();
  assert.equal(failed.records[0].tokens, 12); assert.equal(failed.sources.source.stale, true);
  assert.match(failed.errs[0], /locked/); assert.ok(failed.sources.source.lastSuccessAt);
  failure = null; value = null;
  assert.equal(scan().records[0].tokens, 12);
  value = [{ tokens: 20 }];
  assert.equal(scan().sources.source.stale, false);
  assert.equal(scan().records[0].tokens, 20);
  value = [];
  assert.deepEqual(scan().records, []);
  assert.deepEqual(scan().errs, []);
});

test('first-read failures are visible and do not invent successful history', () => {
  const scan = createSourceScanner([['source', () => { throw new Error('invalid schema'); }], ['uninstalled', () => null]]);
  const result = scan();
  assert.deepEqual(result.records, []);
  assert.equal(result.sources.source.lastSuccessAt, null);
  assert.equal(result.sources.source.stale, false);
  assert.match(result.sources.source.error, /invalid schema/);
  assert.equal(result.sources.uninstalled.available, false);
  assert.equal(result.errs.length, 1);
});

test('a successful fast refresh becomes the fallback for a failing full scan', () => {
  let failed = false;
  const scan = createSourceScanner([['codex', () => { if (failed) throw new Error('log unavailable'); return [{ tokens: 10 }]; }]]);
  scan();
  scan.remember('codex', [{ tokens: 25 }]); failed = true;
  assert.equal(scan().records[0].tokens, 25);
});
