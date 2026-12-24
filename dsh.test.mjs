import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { zstdCompressSync, constants } from 'node:zlib';
import { scanDsh } from './dsh.mjs';

const at = Date.now() - 10000;
const head = (id, extra = {}) => ({ type: 'session', id, version: 4, ...extra });
const event = (type, seq, data = {}, extra = {}) => ({ type, seq, time: at + seq, data, ...extra });
const route = (seq = 0, model = 'deepseek-v4-pro') => event('request/context', seq, { model, provider: 'fixture' });
const u = (input, output = 0, cached = 0, written = 0, reasoning = 0) => ({ inputTokens: input, outputTokens: output, cacheReadTokens: cached, cacheWriteTokens: written, reasoningTokens: reasoning });
const message = (seq, tokens, step = 1, extra = {}) => event('assistant/message', seq, { turn: 1, step, usage: tokens, message: { id: 'message-' + seq }, ...extra });
const total = value => value.recs.reduce((sum, r) => sum + r.in + r.out + r.cr + r.cw, 0);
function fixture(t, cleanup = async () => {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-dsh-test-'));
  fs.mkdirSync(path.join(root, 'sessions'));
  t.after(async () => { await cleanup(); fs.rmSync(root, { recursive: true, force: true }); });
  const write = (dir, rows, name = 'session.v4.jsonl') => {
    const folder = path.join(root, 'sessions', 'workspace', dir); fs.mkdirSync(folder, { recursive: true });
    const file = path.join(folder, name), text = rows.map(row => JSON.stringify(row) + '\n').join('');
    fs.writeFileSync(file, name.endsWith('.zstd') ? zstdCompressSync(Buffer.from(text)) : text);
    return file;
  };
  return { root, write };
}

test('disjoint input/cache/output buckets; final usage replaces stream samples including downward corrections', t => {
  const f = fixture(t);
  f.write('main', [head('main'), route(),
    event('assistant/chunk', 1, { turn: 1, step: 1, chunk: { type: 'usage', usage: u(99, 99) } }),
    message(2, u(25, 8, 60, 5, 4)),
    message(3, u(0), 2, { stream: [{ type: 'chunk', chunk: { type: 'usage', usage: u(100) } }] }),
    event('session/title-llm-request', 4, { usage: u(999) })]);
  const result = scanDsh(f.root, 'fixture');
  assert.equal(total(result), 98); assert.equal(result.recs.length, 1);
  assert.equal(result.recs[0].reasoning, 4); assert.equal(result.recs[0].model, 'deepseek-v4-pro');
  assert.deepEqual(result.meta.warnings, []);
});

test('failed attempts, retries and late settlements are not double counted; compaction has its own route', t => {
  const f = fixture(t);
  f.write('retry', [head('retry'), route(),
    event('assistant/chunk', 1, { turn: 1, step: 1, chunk: { type: 'usage', usage: u(10) } }),
    event('assistant/chunk', 2, { turn: 1, step: 1, chunk: { type: 'finish', reason: { kind: 'error' } } }),
    event('assistant/attempt', 3, { turn: 1, step: 1, stream: [
      { type: 'chunk', chunk: { type: 'usage', usage: u(10) } }, { type: 'chunk', chunk: { type: 'finish' } },
    ] }, { sourceEventSeqs: [1, 2] }),
    event('llm/retry-started', 4, { turn: 1, step: 1 }),
    event('assistant/chunk', 5, { turn: 1, step: 1, chunk: { type: 'usage', usage: u(20) } }),
    { ...message(6, u(20)), sourceEventSeqs: [5] },
    { ...message(7, u(10)), sourceEventSeqs: [1, 2] },
    message(8, u(20), 1, { message: { id: 'message-6' } }),
    event('compaction/summary', 9, { usage: u(3), model: 'summary-model', provider: 'summary-provider' }),
  ]);
  const result = scanDsh(f.root);
  assert.equal(total(result), 33); assert.equal(result.recs.length, 3);
  assert.equal(result.recs.find(r => r.model === 'summary-model').in, 3);
});

test('embedded compact chunk tuples and model switches retain per-request attribution', t => {
  const f = fixture(t);
  f.write('models', [head('models'), route(),
    event('assistant/attempt', 1, { turn: 1, step: 1, stream: [
      ['chunk', at, { type: 'usage', usage: u(7) }], ['chunk', at, { type: 'finish' }],
    ] }), route(2, 'other-model'),
    message(3, undefined, 2, { stream: [{ type: 'chunk', chunk: { type: 'usage', usage: u(9) } }] }),
  ]);
  const result = scanDsh(f.root);
  assert.deepEqual(result.recs.map(r => [r.model, r.in]), [['deepseek-v4-pro', 7], ['other-model', 9]]);
});

test('only the newest log generation counts; mirrored sessions are globally deduplicated', t => {
  const f = fixture(t), rows = amount => [head('same'), route(), message(1, u(amount))];
  f.write('a', rows(999), 'session.jsonl');
  f.write('a', rows(500), 'session.v3.jsonl');
  f.write('a', rows(10), 'session.v4.jsonl.zstd');
  f.write('b', rows(12));
  assert.equal(total(scanDsh(f.root)), 12);
  const plain = f.write('a', rows(15));
  fs.utimesSync(plain, new Date(), new Date(Date.now() + 10000));
  assert.equal(total(scanDsh(f.root)), 15);
});

test('fork inheritance uses the last tagged boundary, not resume markers or the parentSession field alone', t => {
  const f = fixture(t);
  f.write('parent', [head('parent'), route(), message(1, u(100))]);
  f.write('fork', [head('fork', { isSeeded: true }), route(), message(1, u(100)),
    event('session/end-seed', 2, { inherited: true }), message(3, u(7), 2),
    event('session/end-seed', 4), message(5, u(3), 3)]);
  f.write('nested', [head('nested', { isSeeded: true }), route(), message(1, u(100)),
    event('session/end-seed', 2, { inherited: true }), message(3, u(7), 2),
    event('session/end-seed', 4, { inherited: true }), message(5, u(11), 3)]);
  f.write('subagent', [head('subagent', { parentSession: 'parent' }), route(), message(1, u(5))]);
  f.write('incomplete', [head('incomplete', { isSeeded: true }), route(), message(1, u(100))]);
  const result = scanDsh(f.root);
  assert.equal(total(result), 126); assert.equal(result.meta.warnings.length, 1);
  assert.match(result.meta.warnings[0], /继承边界/);
});

test('all concatenated Zstd frames are decoded, UTF-8 boundaries are preserved, incomplete tails recover', t => {
  const f = fixture(t), file = f.write('compressed', [], 'session.v4.jsonl.zstd');
  const text = Buffer.from([head('compressed'), route(0, '模型'), message(1, u(10))].map(v => JSON.stringify(v) + '\n').join(''));
  const split = text.indexOf(Buffer.from('模型')) + 1;
  const first = Buffer.concat([zstdCompressSync(text.subarray(0, split)), zstdCompressSync(text.subarray(split))]);
  const final = zstdCompressSync(Buffer.from(JSON.stringify(message(2, u(20), 2)) + '\n'));
  fs.writeFileSync(file, Buffer.concat([first, final.subarray(0, 6)]));
  let result = scanDsh(f.root);
  assert.equal(total(result), 10); assert.equal(result.recs[0].model, '模型');
  assert.match(result.meta.warnings[0], /压缩日志尾部/);
  fs.appendFileSync(file, final.subarray(6));
  result = scanDsh(f.root);
  assert.equal(total(result), 30); assert.deepEqual(result.meta.warnings, []);
  const read = t.mock.method(fs, 'readFileSync', () => { throw new Error('unchanged logs must not be reread'); });
  assert.equal(total(scanDsh(f.root)), 30); assert.equal(read.mock.callCount(), 0);
});

test('duplicate event replay is collapsed; invalid headers and unsupported generations are explicit errors', t => {
  const f = fixture(t), item = event('compaction/summary', 1, { usage: u(5), model: 'summary' });
  f.write('same-events', [head('events'), route(), item, item]);
  assert.equal(total(scanDsh(f.root)), 5);
  assert.equal(scanDsh(null), null);
  const bad = f.write('bad', [{ type: 'invalid' }]);
  assert.throws(() => scanDsh(f.root), /session 头/);
  fs.writeFileSync(bad, JSON.stringify(head('future', { version: 99 })) + '\n');
  assert.throws(() => scanDsh(f.root), /版本 99/);
});

test('every incomplete frame prefix is excluded; checksummed, empty and skippable frames are accepted', t => {
  const f = fixture(t), file = f.write('frames', [], 'session.v4.jsonl.zstd');
  const prefix = zstdCompressSync(Buffer.from([head('frames'), route(), message(1, u(10))].map(v => JSON.stringify(v) + '\n').join('')));
  const next = zstdCompressSync(Buffer.from(JSON.stringify(message(2, u(20), 2)) + '\n'), { params: { [constants.ZSTD_c_checksumFlag]: 1 } });
  for (let length = 1; length < next.length; length++) {
    fs.writeFileSync(file, Buffer.concat([prefix, next.subarray(0, length)]));
    const result = scanDsh(f.root);
    assert.equal(total(result), 10, 'partial frame length ' + length);
    assert.equal(result.meta.warnings.length, 1);
  }
  const skip = Buffer.alloc(11); skip.writeUInt32LE(0x184d2a50); skip.writeUInt32LE(3, 4);
  fs.writeFileSync(file, Buffer.concat([prefix, zstdCompressSync(Buffer.alloc(0)), skip, next]));
  const result = scanDsh(f.root);
  assert.equal(total(result), 30); assert.deepEqual(result.meta.warnings, []);
});

const input = (seq,id,kind='user') => event('user/message',seq,{role:'user',id,source:{kind},content:[{type:'text',text:'private'}]});
test('Harness model changes and compaction keep one model per prompt and never cross a turn boundary', t => {
  const f=fixture(t);
  f.write('main',[head('main'),event('turn/start',0),input(1,'a'),route(2,'first'),
    event('compaction/summary',3,{usage:u(1),model:'compact'}),message(4,u(3)),route(5,'other'),message(6,u(4),2),
    event('turn/end',7),event('turn/start',8),input(9,'b'),route(10,'second'),message(11,u(3),3),
    event('turn/end',12),route(13,'pending'),input(14,'c')]);
  const result = scanDsh(f.root);
  assert.deepEqual(result.prompts.map(p=>p.model),['first','second','pending']);
  assert.equal(total(result),11);
});
test('dsh counts only direct input, skipping seed history, delegated work and automated context', t => {
  const f = fixture(t);
  const main = [head('main'),input(1,'one'),input(2,'one'),input(3,'auto','runtime-context'),input(4,'job','tool-jobs')];
  f.write('main',main);
  f.write('mirror',main);
  f.write('fork',[head('fork',{isSeeded:true}),input(1,'parent'),event('session/end-seed',2,{inherited:true}),input(3,'two')]);
  f.write('child',[head('child',{delegationDepth:1}),input(1,'delegate')]);
  const result = scanDsh(f.root);
  assert.deepEqual(result.prompts.sort((a,b)=>a.t-b.t),[{t:at+1,chars:7},{t:at+3,chars:7}]);
  assert.deepEqual(result.recs,[]);
  assert.ok(!JSON.stringify(result).includes('private'));
});

test('configured dsh source appears in API and panel, fast refresh updates it, read failures preserve the latest result', { timeout: 25000 }, async t => {
  let child;
  const f = fixture(t, async () => { if (child && child.exitCode === null) { const exited = once(child, 'exit'); child.kill(); await exited; } });
  const rows = [head('api'), route(), message(1, u(10, 2, 3, 1))];
  const file = f.write('main', rows);
  const reservation = net.createServer();
  await new Promise(resolve => reservation.listen(0, '127.0.0.1', resolve));
  const port = reservation.address().port; await new Promise(resolve => reservation.close(resolve));
  const config = path.join(f.root, 'config.json');
  fs.writeFileSync(config, JSON.stringify({ port, sources: { cmdc: false, codex: false, claude: false, opencode: false, devin: false, cursor: false, cursorTracking: false } }));
  child = spawn(process.execPath, ['--no-warnings', fileURLToPath(new URL('./server.mjs', import.meta.url))], {
    env: { ...process.env, TOKEN_METER_CONFIG: config, TOKEN_METER_PORT: String(port), DSH_HOME: f.root }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = ''; child.stderr.on('data', data => { log += data; });
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(log || 'startup timed out')), 10000);
    child.on('error', error => { clearTimeout(timer); reject(error); });
    child.on('exit', code => { clearTimeout(timer); reject(new Error('server exited ' + code + log)); });
    child.stdout.on('data', data => { log += data; if (log.includes('local API:')) { clearTimeout(timer); resolve(); } });
  });
  const base = `http://127.0.0.1:${port}`;
  const read = async force => (await fetch(base + '/api?range=all' + (force ? '&refresh=1' : ''))).json();
  let stats = await read();
  assert.equal(stats.tokens, 16); assert.equal(stats.byCli[0].name, 'dsh'); assert.equal(stats.sources.dsh.records, 1);
  assert.equal(stats.stacks.reduce((sum, bin) => sum + (bin.parts.dsh || 0), 0), 16);
  const ui = await (await fetch(base + '/api/ui')).json();
  assert.equal(ui.paths.find(p => p.id === 'dsh').path, f.root);
  assert.match(await (await fetch(base + '/panel')).text(), /dsh:\['DeepSeek Harness'/);
  await new Promise(resolve => setTimeout(resolve, 5200));
  rows.push(message(2, u(9), 2),input(3,'first')); fs.writeFileSync(file, rows.map(v => JSON.stringify(v) + '\n').join(''));
  stats = await read(); assert.equal(stats.tokens, 25); assert.equal(stats.sources.dsh.records, 2);
  assert.equal(stats.prompts,1);assert.equal(stats.byCli[0].prompts,1);assert.equal(stats.chars,7);
  assert.equal(stats.byCliModel.dsh[0].chars,7);assert.equal(stats.byModel[0].prompts,1);
  fs.writeFileSync(file, '{broken\n'); stats = await read(true);
  assert.equal(stats.tokens, 25); assert.equal(stats.sources.dsh.stale, true); assert.match(stats.errs.join(' '), /dsh/);
  assert.equal(stats.prompts,1);assert.equal(stats.chars,7);
  fs.writeFileSync(file, rows.map(v => JSON.stringify(v) + '\n').join('')); stats = await read(true);
  assert.equal(stats.tokens, 25); assert.equal(stats.sources.dsh.stale, false); assert.deepEqual(stats.errs, []);
});
