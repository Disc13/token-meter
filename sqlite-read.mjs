import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';

const pause = new Int32Array(new SharedArrayBuffer(4));
const observedFiles = new Set();
function isBusy(error) {
  const primary = Number(error.errcode) & 255;
  return primary === 5 || primary === 6 || /SQLITE_(BUSY|LOCKED)|database (?:is )?(?:locked|busy)/i.test(error.message);
}

// Use SQLite's normal WAL/locking protocol. Never copy files, bypass locks,
// change journal mode, or initiate checkpoints on another application's DB.
export function readDatabase(file, read, { attempts = 3, busyTimeoutMs = 100 } = {}) {
  if (!file) return null;
  if (!fs.existsSync(file)) {
    if (observedFiles.has(file)) throw new Error('数据库文件暂时不可用');
    return null;
  }
  for (let attempt = 0; ; attempt++) {
    let db;
    try {
      db = new DatabaseSync(file, { readOnly: true });
      db.exec('PRAGMA query_only=ON; PRAGMA busy_timeout=' + Math.max(0, Math.floor(busyTimeoutMs)));
      db.exec('BEGIN');
      const result = read(db);
      db.exec('COMMIT');
      observedFiles.add(file);
      return result;
    } catch (error) {
      if (!isBusy(error) || attempt + 1 >= attempts) throw error;
    } finally {
      db?.close();
    }
    Atomics.wait(pause, 0, 0, 25);
  }
}

// Release each read transaction before parsing bulky Cursor conversation data.
// Keyset pages avoid OFFSET rescans and keep no permanent SQLite connection.
export function* readKeyPages(file, lower, upper, pageSize = 32) {
  let after = lower, first = true;
  while (true) {
    const rows = readDatabase(file, db => db.prepare(
      `SELECT key,value FROM cursorDiskKV WHERE key ${first ? '>=' : '>'} ? AND key < ? ORDER BY key LIMIT ?`
    ).all(after, upper, pageSize));
    if (rows === null) throw new Error('数据库文件暂时不可用');
    if (!rows.length) return;
    yield rows;
    after = rows.at(-1).key;
    first = false;
    if (rows.length < pageSize) return;
  }
}
