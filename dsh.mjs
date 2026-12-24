import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { StringDecoder } from 'node:string_decoder';
import { assignModel, notePrompt, promptChars } from './prompts.mjs';
import * as zlib from 'node:zlib';

const cache = new Map();
const number = value => Number.isSafeInteger(value) && value >= 0 ? value : 0;
const label = value => typeof value === 'string' && value.trim() ? value : undefined;
const total = r => r.in + r.out + r.cr + r.cw;
function usage(value) {
  if (!value || typeof value !== 'object') return null;
  if (![value.inputTokens, value.outputTokens, value.cacheReadTokens, value.cacheWriteTokens].some(n => Number.isSafeInteger(n) && n >= 0)) return null;
  return { in: number(value.inputTokens), out: number(value.outputTokens),
    cr: number(value.cacheReadTokens), cw: number(value.cacheWriteTokens), reasoning: number(value.reasoningTokens) };
}

function sessionFiles(root) {
  const result = [];
  function walk(dir) {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    const candidates = entries.filter(e => e.isFile() && /^session(?:\.v\d+)?\.jsonl(?:\.zstd)?$/.test(e.name));
    candidates.sort((a, b) => {
      const version = name => Number(name.match(/\.v(\d+)\./)?.[1] || 0);
      return version(b.name) - version(a.name)
        || fs.statSync(path.join(dir, b.name)).mtimeMs - fs.statSync(path.join(dir, a.name)).mtimeMs
        || Number(b.name.endsWith('.zstd')) - Number(a.name.endsWith('.zstd'));
    });
    if (candidates.length) result.push(path.join(dir, candidates[0].name));
    for (const entry of entries) if (entry.isDirectory()) walk(path.join(dir, entry.name));
  }
  walk(path.join(root, 'sessions'));
  return result;
}

function streamInfo(stream) {
  let last = null, finished = false;
  if (!Array.isArray(stream)) return { last, finished };
  for (const entry of stream) {
    // Usage/finish are raw chunk records, not packed text/reasoning runs.
    const parts = Array.isArray(entry) ? entry : [entry];
    for (const part of parts) {
      const chunk = part?.chunk || part;
      if (chunk?.type === 'usage') last = usage(chunk.usage);
      if (chunk?.type === 'finish') finished = true;
    }
  }
  return { last, finished };
}

// Native sync decompression may accept an unfinished frame without throwing.
// Validate frame boundaries first; decompression/checksums remain zlib's job.
function frameEnd(input, start) {
  const need = end => { if (end > input.length) throw new Error('Incomplete Zstd frame'); };
  need(start + 4);
  const magic = input.readUInt32LE(start);
  if (magic >= 0x184d2a50 && magic <= 0x184d2a5f) {
    need(start + 8);
    const end = start + 8 + input.readUInt32LE(start + 4); need(end); return end;
  }
  if (magic !== 0xfd2fb528) throw new Error('Invalid Zstd magic');
  need(start + 5);
  const descriptor = input[start + 4], single = !!(descriptor & 32), sizeFlag = descriptor >>> 6;
  if (descriptor & 8) throw new Error('Reserved Zstd frame flag');
  const contentSizeBytes = sizeFlag ? [0, 2, 4, 8][sizeFlag] : Number(single);
  let cursor = start + 5 + Number(!single) + [0, 1, 2, 4][descriptor & 3] + contentSizeBytes;
  need(cursor);
  while (true) {
    need(cursor + 3);
    const block = input[cursor] | input[cursor + 1] << 8 | input[cursor + 2] << 16;
    const kind = block >>> 1 & 3;
    if (kind === 3) throw new Error('Reserved Zstd block type');
    cursor += 3 + (kind === 1 ? 1 : block >>> 3);
    need(cursor);
    if (block & 1) break;
  }
  cursor += descriptor & 4 ? 4 : 0;
  need(cursor);
  return cursor;
}

// Keep metering evidence only. Prompts, tools, response text and credentials
// are never retained in the scanner's in-memory cache.
function readSession(file) {
  const stat = fs.statSync(file), fingerprint = `${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
  if (cache.get(file)?.fingerprint === fingerprint) return cache.get(file).value;
  const events = [], references = new Set(), warnings = [];
  let header = null, pending = '', lineNumber = 0;
  function line(text, tail = false) {
    lineNumber++;
    if (!text.trim()) return;
    let event;
    try { event = JSON.parse(text); }
    catch { warnings.push(tail ? '会话末行尚未完整写入，暂不统计' : `会话含无效 JSON 行（第 ${lineNumber} 行）`); return; }
    if (event.type === 'session') { header ||= { id: event.id, version: event.version ?? 0, isSeeded: event.isSeeded, delegated: event.delegationDepth > 0 }; return; }
    const data = event.data || {}, type = event.type;
    const base = { type, seq: event.seq, time: event.time, turn: data.turn, step: data.step };
    if (type === 'request/context' || type === 'request/header') {
      const route = type === 'request/context' ? data : data.header?.config || {};
      events.push({ ...base, model: label(route.model), provider: label(route.provider) });
    } else if (type === 'session/end-seed') events.push({ ...base, inherited: data.inherited === true });
    else if (type === 'user/message' && data.source?.kind === 'user') {
      events.push({ ...base, messageId: label(data.id) || label(data.source.rpcId), chars: promptChars(data.content, 'dsh') });
    } else if (type === 'llm/retry-started' || type === 'turn/start' || type === 'turn/end') events.push(base);
    else if (type === 'assistant/chunk' && ['usage', 'finish'].includes(data.chunk?.type)) {
      events.push({ ...base, sample: usage(data.chunk.usage), chunk: data.chunk.type }); references.add(event.seq);
    } else if (type === 'assistant/message' || type === 'assistant/attempt') {
      const embedded = streamInfo(data.stream);
      events.push({ ...base, sample: usage(data.usage) || embedded.last, finished: embedded.finished,
        messageId: label(data.message?.id), model: label(data.message?.source?.model), provider: label(data.message?.source?.provider),
        refs: Array.isArray(event.sourceEventSeqs) ? event.sourceEventSeqs.filter(seq => references.has(seq)) : [] });
      references.add(event.seq);
    } else if (type === 'compaction/summary') {
      events.push({ ...base, sample: usage(data.usage), model: label(data.model), provider: label(data.provider) });
    }
  }
  const decoder = new StringDecoder('utf8');
  function consume(buffer) {
    pending += decoder.write(buffer);
    let start = 0, end;
    while ((end = pending.indexOf('\n', start)) !== -1) { line(pending.slice(start, end)); start = end + 1; }
    pending = pending.slice(start);
  }
  const input = fs.readFileSync(file);
  if (file.endsWith('.zstd')) {
    if (!zlib.zstdDecompressSync) throw new Error('dsh 压缩日志需要支持 Zstd 的 Node.js 22.15+，请升级 Node.js');
    let offset = 0;
    while (offset < input.length) {
      try {
        const end = frameEnd(input, offset);
        const result = zlib.zstdDecompressSync(input.subarray(offset, end), { info: true, maxOutputLength: 128 * 1024 * 1024 });
        if (result.engine.bytesWritten !== end - offset) throw new Error('Incomplete Zstd frame consumption');
        consume(result.buffer); offset = end;
      } catch {
        // Preserve complete frames. A concurrently appended tail will be read
        // next time; a stable incomplete/corrupt tail remains visibly flagged.
        const after = fs.statSync(file);
        if (after.size === stat.size && after.mtimeMs === stat.mtimeMs) warnings.push('压缩日志尾部未完成或损坏，暂只统计已完整写入的帧');
        break;
      }
    }
  } else consume(input);
  pending += decoder.end();
  if (pending.trim()) line(pending, true);
  if (!label(header?.id)) throw new Error('dsh 会话缺少有效的 session 头');
  if (!Number.isInteger(header.version) || header.version < 0 || header.version > 4) throw new Error(`尚不支持 dsh 会话版本 ${header.version}`);
  const unique = new Map();
  for (const event of events) {
    if (!Number.isSafeInteger(event.seq) || event.seq < 0) { warnings.push('会话含无效的事件序号，已跳过'); continue; }
    unique.set(event.seq, event);
  }
  const value = { header, events: [...unique.values()], warnings };
  cache.set(file, { fingerprint, value });
  return value;
}

function sessionRecords({ header, events, warnings }, machine, prompts) {
  const boundary = events.filter(e => e.type === 'session/end-seed' && e.inherited).at(-1);
  if (header.isSeeded && !boundary) {
    warnings.push('分叉会话的继承边界尚未完整写入，暂不计入');
    return [];
  }
  const cutoff = boundary?.seq ?? -1;
  const states = new Map(), slots = [], seqSlots = new Map(), messageSlots = new Map();
  let route = { model: 'unknown', provider: null }, compactIndex = 0;
  const pending = [];
  const resolve = model => {
    if (!model || model === 'unknown') return;
    for (const prompt of pending.splice(0)) assignModel(prompt,model);
  };
  const stepKey = event => Number.isSafeInteger(event.turn) && Number.isSafeInteger(event.step)
    ? `${event.turn}:${event.step}` : `seq:${event.seq}`;
  function slotFor(event) {
    const referenced = event.refs?.map(seq => seqSlots.get(seq)).find(Boolean);
    if (referenced) return referenced;
    if (event.messageId && messageSlots.has(event.messageId)) return messageSlots.get(event.messageId);
    const key = stepKey(event);
    let state = states.get(key);
    if (!state) { state = { index: 0, current: null }; states.set(key, state); }
    if (!state.current || state.current.closed) {
      state.current = { key: `${header.id}:step:${key}:${state.index++}`, firstSeq: event.seq, closed: false, record: null };
      slots.push(state.current);
    }
    return state.current;
  }
  function record(event, sample, key) {
    return { cli: 'dsh', machine, ...sample, model: event.model || route.model || 'unknown',
      provider: event.provider || route.provider, t: typeof event.time === 'number' ? event.time : Date.parse(event.time),
      requestId: key, sessionId: header.id, cost: null, billing: 'list' };
  }
  for (const event of events) {
    if (event.type === 'turn/start' || event.type === 'turn/end') {
      resolve(route.model); pending.length = 0;
      continue;
    }
    if (event.type === 'user/message') {
      if (!header.delegated && event.seq > cutoff) {
        const id = event.messageId || `${header.id}:${event.seq}`;
        const prompt = notePrompt(prompts, id, event.time, event.chars);
        if (prompt) pending.push(prompt);
      }
      continue;
    }
    if (event.type === 'request/context' || event.type === 'request/header') {
      route = { model: event.model || route.model, provider: event.provider || route.provider }; continue;
    }
    if (event.type === 'llm/retry-started') {
      const state = states.get(stepKey(event)); if (state) state.current = null;
      continue;
    }
    if (event.type === 'session/end-seed') {
      if (event.seq === cutoff) for (const state of states.values()) state.current = null;
      continue;
    }
    if (event.type === 'compaction/summary') {
      const key = `${header.id}:compaction:${compactIndex++}`;
      if (event.sample && event.seq > cutoff) slots.push({ record: record(event, event.sample, key) });
      continue;
    }
    const slot = slotFor(event);
    if (event.seq > cutoff && slot.firstSeq > cutoff && event.sample && total(event.sample) > 0) {
      resolve(event.model || route.model);
    }
    if (event.sample && event.seq > cutoff && slot.firstSeq > cutoff) slot.record = record(event, event.sample, slot.key);
    if (event.messageId) messageSlots.set(event.messageId, slot);
    seqSlots.set(event.seq, slot);
    if (event.type === 'assistant/message' || (event.type === 'assistant/attempt' && event.finished)) slot.closed = true;
  }
  resolve(route.model);
  return slots.map(slot => slot.record).filter(r => r && total(r) > 0);
}

export function scanDsh(root, machine = os.hostname()) {
  const sessions = root && path.join(root, 'sessions');
  if (!sessions || !fs.existsSync(sessions)) return null;
  const files = sessionFiles(root), active = new Set(files), best = new Map(), warnings = new Set(), prompts = new Map();
  for (const file of cache.keys()) if (!active.has(file)) cache.delete(file);
  for (const file of files) {
    const parsed = readSession(file);
    const localWarnings = [...parsed.warnings];
    const records = sessionRecords({ ...parsed, warnings: localWarnings }, machine, prompts);
    for (const warning of localWarnings) warnings.add(warning);
    for (const record of records) {
      const previous = best.get(record.requestId);
      if (!previous || total(record) > total(previous) || (total(record) === total(previous) && record.out > previous.out)) best.set(record.requestId, record);
    }
  }
  return { recs: [...best.values()], prompts: [...prompts.values()], meta: { sessions: files.length, warnings: [...warnings] } };
}
