import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { scanOpencode, scanDevin, scanCursor } from './server.mjs';
import { scanCursorEstimate } from './cursor-scan.mjs';

const total = records => records.reduce((sum, r) => sum + r.in + r.out + r.cr + r.cw, 0);
function fixture(t, beforeCleanup = async () => {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-databases-')), handles = [];
  const create = name => {
    const file = path.join(dir, name + '.db'), db = new DatabaseSync(file);
    db.exec('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0');
    handles.push(db); return { file, db };
  };
  t.after(async () => { await beforeCleanup(); for (const db of handles) db.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const open = create('open'), devin = create('devin'), cursor = create('cursor'), tracking = create('tracking');
  const now = Date.now();
  open.db.exec(`CREATE TABLE message(time_created INTEGER,data TEXT,id TEXT,session_id TEXT);
    CREATE TABLE session(id TEXT,parent_id TEXT); CREATE TABLE part(message_id TEXT,data TEXT);
    INSERT INTO session VALUES('main',NULL),('child','main'); CREATE TABLE event(data BLOB)`);
  const usage = { tokens: { input: 10, output: 4, reasoning: 1, cache: { read: 20, write: 2 } }, modelID: 'test-model', cost: .1 };
  open.db.prepare('INSERT INTO message(time_created,data) VALUES(?,?)').run(now, JSON.stringify({...usage,parentID:'a'}));
  for (const [id,session,type,synthetic] of [['a','main','text',false],['a','main','file',false],['b','main','text',true],['c','main','compaction',false],['d','child','text',false]]) {
    if(type!=='file') open.db.prepare('INSERT INTO message VALUES(?,?,?,?)').run(now,JSON.stringify({role:'user',model:{modelID:'requested'},summary:{diffs:['x'.repeat(250000)]}}),id,session);
    open.db.prepare('INSERT INTO part VALUES(?,?)').run(id,JSON.stringify({type,synthetic,text:'A 你'}));
  }
  open.db.prepare('INSERT INTO part VALUES(?,?)').run('a',JSON.stringify({type:'text',text:'OK!'}));
  open.db.prepare('INSERT INTO message(time_created,data) VALUES(?,?)').run(now, '{"tokens":');
  open.db.exec('INSERT INTO event VALUES(zeroblob(1000000))');
  devin.db.exec('CREATE TABLE sessions(id TEXT,model TEXT); CREATE TABLE message_nodes(session_id TEXT,chat_message TEXT,created_at TEXT,node_id TEXT,parent_node_id TEXT)');
  devin.db.prepare('INSERT INTO sessions VALUES(?,?)').run('session', 'current-model');
  const message = { role: 'assistant', message_id: 'msg1', metadata: { request_id: 'r1', generation_model: 'swe-2-high',
    started_generation_at: new Date(now).toISOString(), metrics: { input_tokens: 10, output_tokens: 4, cache_read_tokens: 6, cache_creation_tokens: 2 } } };
  const addDevin = value => devin.db.prepare('INSERT INTO message_nodes VALUES(?,?,?,?,?)').run('session', JSON.stringify(value), new Date(now).toISOString(),
    value.role+value.message_id,value.role==='assistant' && value.message_id==='msg1'?'useru':null);
  addDevin(message); addDevin(message);
  addDevin({ role: 'assistant', metadata: { request_id: 'r2', num_tokens: 9, generation_model: 'test-model' } });
  addDevin({ ...message, role: 'user' });
  for (const id of ['u','u','v']) addDevin({role:'user',message_id:id,content:'attached file',metadata:{
    extensions:{'chisel/acp-content-blocks':[{type:'text',text:'改一下'},{type:'resource',text:'attached file'}]},
    is_user_input:id==='u',created_at:new Date(now).toISOString()}});
  cursor.db.exec('CREATE TABLE cursorDiskKV(key TEXT PRIMARY KEY,value TEXT)');
  const put = (key, value) => cursor.db.prepare('INSERT INTO cursorDiskKV VALUES(?,?)').run(key, JSON.stringify(value));
  put('composerData:conv', { modelConfig: { modelName: 'test-model' } });
  for (const [id, text, type, tick] of [['u1','abcd','user',0],['a1','abcdefgh','assistant',1],['u2','你好','user',2],['a2','ijkl','assistant',3]]) {
    put('bubbleId:conv:' + id, { tokenCount: 0, text, type, createdAt: new Date(now - 4000 + tick * 1000).toISOString() });
  }
  for (let i = 0; i < 70; i++) put('bubbleId:empty:' + String(i).padStart(3, '0'), { tokenCount: 0, text: '' });
  tracking.db.exec('CREATE TABLE ai_code_hashes(model TEXT); INSERT INTO ai_code_hashes VALUES(\'test-model\'),(\'test-model\'),(NULL)');
  return { dir, open, devin, cursor, tracking, now, usage };
}

test('all SQLite scanners read live WALs without copying and preserve token attribution', t => {
  const f = fixture(t);
  const copy = t.mock.method(fs, 'copyFileSync', () => { throw new Error('Copying agent databases is forbidden'); });
  const originals = [f.open, f.devin, f.cursor, f.tracking].map(({ file }) => [fs.readFileSync(file), fs.readFileSync(file + '-wal')]);
  const open = scanOpencode(f.open.file), devin = scanDevin(f.devin.file), cursor = scanCursorEstimate(f.cursor.file, 'fixture');
  assert.equal(total(open), 37); assert.equal(open.length, 1); assert.equal(open[0].cost, .1);
  assert.equal(total(devin), 31); assert.equal(devin.length, 2); assert.equal(devin[0].model, 'swe-2');
  assert.equal(total(cursor), 9); assert.equal(cursor.length, 2); assert.ok(cursor.every(r => r.model === 'test-model' && r.billing === 'estimate'));
  assert.equal(scanCursor(f.tracking.file).meta.requests, 3);
  assert.deepEqual(scanCursor(f.tracking.file).meta.models, ['test-model']);
  assert.equal(copy.mock.callCount(), 0);
  assert.throws(() => scanCursorEstimate(path.join(f.dir, 'disappeared.db'), 'fixture'), /暂时不可用/);
  [f.open, f.devin, f.cursor, f.tracking].forEach(({ file }, i) => {
    assert.deepEqual(fs.readFileSync(file), originals[i][0]);
    assert.deepEqual(fs.readFileSync(file + '-wal'), originals[i][1]);
  });
});

test('API needs no temporary DB space, retains failed sources, and recovers Cursor background results', { timeout: 30000 }, async t => {
  let child;
  const f = fixture(t, async () => {
    if (child && child.exitCode === null && child.signalCode === null) {
      const exited = once(child, 'exit');
      child.kill();
      await exited;
    }
  }), reserved = net.createServer();
  await new Promise(resolve => reserved.listen(0, '127.0.0.1', resolve));
  const port = reserved.address().port;
  await new Promise(resolve => reserved.close(resolve));
  const config = path.join(f.dir, 'config.json'), notDirectory = path.join(f.dir, 'cannot-create-temp-files');
  fs.writeFileSync(notDirectory, 'This is a file, not a temp directory.');
  fs.writeFileSync(config, JSON.stringify({ port, sources: { cmdc: false, codex: false, dsh: false, claude: false,
    opencode: f.open.file, devin: f.devin.file, cursor: f.cursor.file, cursorTracking: f.tracking.file } }));
  child = spawn(process.execPath, ['--no-warnings', fileURLToPath(new URL('./server.mjs', import.meta.url))], {
    cwd: f.dir, env: { ...process.env, TOKEN_METER_CONFIG: config, TOKEN_METER_PORT: String(port),
      TEMP: notDirectory, TMP: notDirectory, TMPDIR: notDirectory }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = ''; child.stderr.on('data', text => { log += text; });
  const base = `http://127.0.0.1:${port}`;
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(log || 'startup timed out')), 10000);
    child.on('error', error => { clearTimeout(timer); reject(error); });
    child.on('exit', code => { clearTimeout(timer); reject(new Error('server exited ' + code + log)); });
    child.stdout.on('data', text => { log += text; if (log.includes('local API:')) { clearTimeout(timer); resolve(); } });
  });
  const fetchStats = async force => (await fetch(base + '/api?range=all' + (force ? '&refresh=1' : ''))).json();
  async function settled() {
    const end = Date.now() + 5000;
    while (Date.now() < end) { const stats = await fetchStats(); if (!stats.sources.cursor.pending) return stats; await new Promise(r => setTimeout(r, 20)); }
    throw new Error('Cursor did not settle: ' + log);
  }
  let stats = await settled();
  assert.equal(stats.tokens, 77); assert.deepEqual(stats.errs, []);
  assert.equal(stats.prompts,4);
  assert.equal(stats.chars,14);
  assert.equal(stats.byCliModel.devin.find(m=>m.name==='swe-2').chars,3);
  assert.equal(stats.byCliModel.opencode.find(m=>m.name==='test-model').chars,5);
  assert.equal(stats.byCliModel.cursor.find(m=>m.name==='test-model').chars,6);
  assert.equal(stats.byModel.find(m=>m.name==='test-model').prompts,3);
  assert.deepEqual(Object.fromEntries(stats.byCli.map(r=>[r.name,r.chars])),{opencode:5,devin:3,cursor:6});
  assert.deepEqual(Object.fromEntries(stats.byCli.map(r=>[r.name,r.prompts])),{opencode:1,devin:1,cursor:2});
  f.open.db.exec('ALTER TABLE message RENAME TO unavailable');
  stats = await fetchStats(true);
  assert.equal(stats.byCli.find(r => r.name === 'opencode').tokens, 37);
  assert.equal(stats.sources.opencode.stale, true); assert.match(stats.errs.join(' '), /opencode/);
  assert.equal(stats.prompts,4);
  await settled();
  f.open.db.exec('ALTER TABLE unavailable RENAME TO message');
  f.open.db.prepare('INSERT INTO message(time_created,data) VALUES(?,?)').run(f.now, JSON.stringify(f.usage));
  await fetchStats(true); stats = await settled();
  assert.equal(stats.byCli.find(r => r.name === 'opencode').tokens, 74);
  assert.equal(stats.sources.opencode.stale, false); assert.deepEqual(stats.errs, []);
  f.cursor.db.exec('ALTER TABLE cursorDiskKV RENAME TO unavailable');
  await fetchStats(true); stats = await settled();
  assert.equal(stats.byCli.find(r => r.name === 'cursor').tokens, 9);
  assert.equal(stats.sources.cursor.estimateStale, true); assert.match(stats.errs.join(' '), /cursor/);
  f.cursor.db.exec('ALTER TABLE unavailable RENAME TO cursorDiskKV');
  await fetchStats(true); stats = await settled();
  assert.equal(stats.byCli.find(r => r.name === 'cursor').tokens, 9);
  assert.equal(stats.sources.cursor.estimateStale, false); assert.deepEqual(stats.errs, []);
  f.tracking.db.exec('ALTER TABLE ai_code_hashes RENAME TO unavailable');
  await fetchStats(true); stats = await settled();
  assert.equal(stats.sources.cursor.requests, 3);
  assert.equal(stats.sources.cursor.stale, true); assert.match(stats.errs.join(' '), /cursor/);
  f.tracking.db.exec('ALTER TABLE unavailable RENAME TO ai_code_hashes');
  await fetchStats(true); stats = await settled();
  assert.equal(stats.sources.cursor.stale, false); assert.deepEqual(stats.errs, []);
  f.cursor.db.exec('DELETE FROM cursorDiskKV');
  await fetchStats(true); stats = await settled();
  assert.equal(stats.byCli.some(r => r.name === 'cursor'), false);
  assert.equal(stats.sources.cursor.estRecords, 0);
  assert.equal(stats.prompts,2);
  assert.equal(f.open.db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
});
