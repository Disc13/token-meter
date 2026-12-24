// Segment once per submission so emoji sequences and combining marks count as
// one visible character. Do not persist the string or its segments.
const graphemes = new Intl.Segmenter('zh', { granularity: 'grapheme' });
function plainText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.map(part => {
    if (typeof part === 'string') return part;
    if (!['text','input_text'].includes(part?.type) || typeof part.text !== 'string') return '';
    return part.text;
  }).join('\n');
}

export function promptChars(content, cli) {
  let text = plainText(content).trim();
  if (cli === 'codex' && /^(?:<in-app-browser-context\b|# (?:Files (?:mentioned|pasted) by the user|Context from my IDE)\b)/i.test(text)) {
    const marker = /^## My request(?: for Codex)?:[ \t]*\r?$/im.exec(text);
    text = marker ? text.slice(marker.index + marker[0].length)
      : text.replace(/^<in-app-browser-context\b[^>]*>[\s\S]*?<\/in-app-browser-context>/i, '');
  }
  if (cli === 'cursor') {
    const query = /<user_query>([\s\S]*?)<\/user_query>\s*$/i.exec(text);
    if (query) text = query[1];
  }
  if (cli === 'devin') {
    // Some handoffs append a numbered transcript to a short instruction.
    // Require both the boundary and a second message, not just a long input.
    const boundary = /\r?\n\r?\n=== message 0 - [a-z_]+ ===\r?\n/i.exec(text);
    if (boundary && /^=== message 1 - [a-z_]+ ===\r?$/im.test(text.slice(boundary.index))) {
      text = text.slice(0, boundary.index);
    }
  }
  if (cli === 'claude' || cli === 'cmdc') {
    text = text.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/gi, '');
  }
  let count = 0;
  for (const {segment} of graphemes.segment(text)) {
    if (/[^\s\u200b\u200c\u200d]/u.test(segment)) count++;
  }
  return count;
}

// Replays can retain the ID but change the timestamp or omit the original
// text. Prefer the earliest copy, breaking ties in favour of nonempty text.
export function notePrompt(map, id, time, chars) {
  const t = typeof time === 'number' ? time : Date.parse(time);
  if (!id || !(t > 0) || !Number.isFinite(t)) return;
  const prior = map.get(id);
  if (!prior || t < prior.t || (t === prior.t && !prior.chars && chars)) map.set(id, {t, chars});
  return map.get(id);
}

// The first reply owns the prompt. Further tool steps, retries and model
// changes may contribute tokens but must never duplicate the submission.
export function assignModel(prompt, model) {
  if (prompt && !prompt.model && typeof model === 'string' && model && model !== '?' && model !== 'unknown') prompt.model = model;
}
