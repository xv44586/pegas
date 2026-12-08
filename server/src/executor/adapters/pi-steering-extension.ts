import { rename, writeFile } from 'node:fs/promises';
import { steerFrame } from '../../domain/steering-evidence.js';

export function buildPiSteeringExtension(readyFile: string): string {
  return `
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';

const capability = JSON.parse(readFileSync(process.env.PEGAS_RUN_CAP_FILE, 'utf8'));
const frame = new RegExp(${JSON.stringify(steerFrame.source)}, 'u');

function observe(body) {
  const payload = JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = request({
      socketPath: capability.socketPath,
      method: 'POST',
      path: '/bridge/steering-evidence',
      headers: {
        'x-pegas-cap': capability.secret,
        'content-type': 'application/json',
        'content-length': Buffer.byteLength(payload),
      },
      signal: AbortSignal.timeout(1500),
    }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('error', reject);
      res.on('end', () => {
        try {
          if (res.statusCode !== 200) throw new Error('Pegas could not record steering evidence.');
          resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
        } catch (error) {
          reject(error);
        }
      });
    });
    req.on('error', reject);
    req.end(payload);
  });
}

function taggedText(message) {
  if (message?.role !== 'user') return null;
  if (typeof message.content === 'string') return frame.exec(message.content);
  const first = Array.isArray(message.content) && message.content[0];
  return first?.type === 'text' && typeof first.text === 'string' ? frame.exec(first.text) : null;
}

function projectMessages(messages) {
  const candidates = [];
  const ordered = messages.map((message) => {
    const tag = taggedText(message);
    if (!tag) return { message };
    const [prefix, runId, eventId] = tag;
    const isString = typeof message.content === 'string';
    const text = (isString ? message.content : message.content[0].text).slice(prefix.length);
    candidates.push({ runId, eventId, digest: createHash('sha256').update(text).digest('hex') });
    const content = isString ? text : [{ ...message.content[0], text }, ...message.content.slice(1)];
    return { eventId, runId, message: { ...message, content } };
  });
  return {
    candidates,
    select(admitted = [], includeReferences = false) {
      const ids = new Set(admitted);
      return ordered.filter(({ eventId }) => !eventId || ids.has(eventId)).map(({ eventId, runId, message }) => {
        if (!includeReferences || !eventId || runId !== capability.runId) return message;
        const content = typeof message.content === 'string' ? [{ type: 'text', text: message.content }] : message.content;
        return { ...message, content: [...content, { type: 'text', text: 'Pegas follow-up reference: ' + eventId }] };
      });
    },
  };
}

export default function (pi) {
  let current;
  pi.on('context', ({ messages }) => {
    let marker;
    try { marker = JSON.parse(readFileSync(${JSON.stringify(readyFile + '.compact')}, 'utf8')); }
    catch { return; }
    if (!messages.length || !Number.isFinite(marker.at) || typeof marker.checkpoint !== 'string') return;
    // Preserve the original task instructions and the assistant/tool exchange in flight at the cut.
    const firstNew = messages.findIndex(m => m.timestamp >= marker.at);
    const cut = firstNew < 0 ? messages.length : firstNew;
    const prefix = messages.slice(0, cut);
    const lastAssistant = prefix.findLastIndex(m => m.role === 'assistant');
    const boundary = lastAssistant < 0 ? cut : lastAssistant;
    const kept = prefix.slice(0, boundary).filter((m, i) => i === 0 || taggedText(m));
    const summary = { role: 'user', timestamp: marker.at, content: [{ type: 'text', text: 'progress.md\\n' + marker.checkpoint }] };
    return { messages: [...kept, summary, ...messages.slice(boundary)] };
  });
  pi.on('session_start', () => writeFileSync(${JSON.stringify(readyFile)}, '1', { mode: 0o600, flag: 'wx' }));
  pi.on('cache_warming_decision', () => ({ action: 'stop' }));
  pi.on('session_before_compact', async ({ preparation }) => {
    // Pi flattens these messages into one prompt. Project them before it builds that prompt.
    const history = projectMessages(preparation.messagesToSummarize);
    const prefix = projectMessages(preparation.turnPrefixMessages);
    const messages = [...history.candidates, ...prefix.candidates];
    if (messages.length === 0) return;
    preparation.messagesToSummarize = history.select();
    preparation.turnPrefixMessages = prefix.select();
    try {
      const { admitted } = await observe({ phase: 'history', messages });
      preparation.messagesToSummarize = history.select(admitted);
      preparation.turnPrefixMessages = prefix.select(admitted);
    } catch {
      return { cancel: true };
    }
  });
  pi.on('before_provider_request', async ({ payload }) => {
    current = undefined;
    if (!Array.isArray(payload?.messages)) return;
    const { candidates, select } = projectMessages(payload.messages);
    if (candidates.length === 0) return;
    // The extension runner preserves the original payload when a hook throws. Scrub it before I/O.
    payload.messages = select();
    const batch = randomUUID();
    let result;
    try {
      result = await observe({ phase: 'request', batch, messages: candidates });
    } catch {
      return;
    }
    payload.messages = select(result.admitted, true);
    if (result.observed.length > 0) current = { batch, eventIds: result.observed, received: false };
  });
  pi.on('after_provider_response', ({ status }) => {
    if (current && status >= 200 && status < 300) current.received = true;
  });
  pi.on('message_end', async ({ message }) => {
    if (message.role !== 'assistant' || !current) return;
    const { received, batch, eventIds } = current;
    current = undefined;
    const usable = message.content.some((part) =>
      (part.type === 'text' && typeof part.text === 'string' && part.text.trim().length > 0)
      || (message.stopReason === 'toolUse' && part.type === 'toolCall'
        && typeof part.id === 'string' && part.id.length > 0 && typeof part.name === 'string' && part.name.length > 0
        && part.arguments !== null && typeof part.arguments === 'object' && !Array.isArray(part.arguments)));
    if (!received || !['stop', 'toolUse', 'length'].includes(message.stopReason) || !usable) return;
    try {
      await observe({ phase: 'response', batch, eventIds });
    } catch {
      // Missing evidence leaves the instruction unconfirmed.
    }
  });
}
`;
}

export async function schedulePiContextWindow(ready: string, checkpoint: string, active: boolean) {
  if (!active) throw new Error('当前执行器暂不支持切换上下文。');
  const path = ready + '.compact';
  await writeFile(path + '.tmp', JSON.stringify({ at: Date.now(), checkpoint }), { mode: 0o600 });
  await rename(path + '.tmp', path);
}
