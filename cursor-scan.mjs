import { parentPort, workerData } from 'node:worker_threads';
import fs from 'node:fs';
import { readKeyPages } from './sqlite-read.mjs';
import { assignModel, notePrompt, promptChars } from './prompts.mjs';

// Cursor often stores two representations of the very same submission.
function cursorText(j) {
  if (typeof j.text === 'string' && j.text.trim()) return j.text;
  if (!j.richText) return '';
  let doc = j.richText;
  if (typeof doc === 'string') {
    if (!doc.trimStart().startsWith('{')) return doc;
    try { doc = JSON.parse(doc); } catch { return ''; }
  }
  const parts = [], pending = [doc];
  while (pending.length) {
    const node = pending.pop();
    if (node?.type === 'text' && typeof node.text === 'string') parts.push(node.text);
    else if (Array.isArray(node?.content)) {
      for (let i = node.content.length - 1; i >= 0; i--) pending.push(node.content[i]);
    }
  }
  return parts.join('');
}
const CAP = 256000;
function estTok(str) {
  if (!str) return 0;
  let cjk = 0, other = 0;
  for (let i = 0; i < str.length; i++) {
    const c = str.charCodeAt(i);
    if (c >= 0x4E00 && c <= 0x9FFF) cjk++;
    else other++;
  }
  return cjk + Math.ceil(other / 4);
}
function blob(v) {
  if (!v) return '';
  if (typeof v === 'string') return v;
  try { return JSON.stringify(v); } catch { return ''; }
}
export function scanCursorData(p, machine) {
  const out = [], prompts = new Map();
  if (!p) return { recs: out, prompts: [] };
  if (!fs.existsSync(p)) throw new Error('数据库文件暂时不可用');
  const convModel = new Map();
  for (const page of readKeyPages(p, 'composerData:', 'composerData;')) for (const r of page) {
    try {
      const v = Buffer.isBuffer(r.value) ? r.value.toString() : String(r.value);
      const j = JSON.parse(v);
      const name = j.modelConfig && j.modelConfig.modelName;
      if (name) convModel.set(String(r.key).slice('composerData:'.length), name);
    } catch {}
  }
  const groups = new Map();
  for (const page of readKeyPages(p, 'bubbleId:', 'bubbleId;')) for (const r of page) {
    try {
      const v = Buffer.isBuffer(r.value) ? r.value.toString() : (r.value instanceof Uint8Array ? Buffer.from(r.value).toString() : r.value);
      if (typeof v !== 'string') continue;
      const j = JSON.parse(v);
      const user = j.type === 'user' || j.type === 1;
      let prompt;
      if (user && !j.isSynthetic && !j.isToolResult && ((typeof j.text === 'string' && j.text.trim()) || j.richText || j.images?.length || j.attachedCodeChunks?.length)) {
        prompt = notePrompt(prompts, j.bubbleId || r.key, j.createdAt, promptChars(cursorText(j), 'cursor'));
      }
      const metered = v.includes('tokenCount');
      if (!metered && !prompt) continue;
      const text = (j.text || '') + (j.richText || '') + (typeof j.thinking === 'string' ? j.thinking : '')
        + blob(j.allThinkingBlocks) + blob(j.toolResults) + blob(j.attachedCodeChunks);
      const tok = metered ? estTok(text) : 0;
      if (!tok && !prompt) continue;
      const parts = String(r.key).split(':');
      const conv = parts.length >= 3 ? parts[1] : 'x';
      const arr = groups.get(conv) || [];
      arr.push({
        t: Date.parse(j.createdAt || 0) || 0,
        user, prompt,
        tok,
        model: (j.modelInfo && j.modelInfo.modelName) || '',
      });
      groups.set(conv, arr);
    } catch {}
  }
  for (const [conv, arr] of groups) {
    arr.sort((a, b) => a.t - b.t);
    const q = [];
    const inputs = [];
    let ctx = 0, pending = 0, asst = 0, model = convModel.get(conv) || 'default', turnT = 0;
    const pushCtx = (n) => {
      if (!n) return;
      q.push(n); ctx += n;
      while (ctx > CAP && q.length > 1) ctx -= q.shift();
    };
    const flush = () => {
      if (!asst) return;
      out.push({ cli: 'cursor', model, machine, t: turnT,
        in: pending, out: asst, cr: ctx, cw: 0, cost: null, billing: 'estimate' });
      pushCtx(pending + asst);
      pending = 0; asst = 0;
    };
    for (const b of arr) {
      if (b.prompt) inputs.push(b);
      if (!b.user && inputs.length) {
        for (const input of inputs.splice(0)) assignModel(input.prompt, b.model || input.model || convModel.get(conv));
      }
      if (!b.tok) continue;
      if (b.model) model = b.model;
      if (b.user) { if (asst) flush(); pending += b.tok; }
      else { asst += b.tok; turnT = b.t || turnT; }
    }
    for (const input of inputs) assignModel(input.prompt, input.model || convModel.get(conv));
    flush();
  }
  return { recs: out, prompts: [...prompts.values()] };
}
export function scanCursorEstimate(p, machine) { return scanCursorData(p, machine).recs; }
if (parentPort) parentPort.postMessage(scanCursorData(workerData.path, workerData.machine));
