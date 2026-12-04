import { readEventFrames } from '@pegas/contracts';
import type { LlmProtocol } from '../domain/llm-client.js';

type Frame = Record<string, unknown>;
const record = (value: unknown): Frame => value && typeof value === 'object' ? value as Frame : {};
const list = (value: unknown): Frame[] => Array.isArray(value) ? value.map(record) : [];
const text = (value: unknown) => typeof value === 'string' ? value : '';
const count = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;

export interface ChatStreamUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  costUsd?: number;
}

export interface ProviderChatResult {
  completed: boolean;
  usage?: ChatStreamUsage;
}

export class ChatStreamRejected extends Error {
  constructor(readonly status: number) { super('The model gateway rejected the request.'); }
}

function getUsage(protocol: LlmProtocol, source: Frame): ChatStreamUsage | undefined {
  const input = count(source[protocol === 'openai-chat' ? 'prompt_tokens' : protocol === 'gemini' ? 'promptTokenCount' : 'input_tokens']);
  const output = count(source[protocol === 'openai-chat' ? 'completion_tokens' : protocol === 'gemini' ? 'candidatesTokenCount' : 'output_tokens']);
  if (input === undefined || output === undefined) return;
  const cacheRead = protocol === 'openai-chat' ? record(source.prompt_tokens_details).cached_tokens
    : protocol === 'openai-responses' ? record(source.input_tokens_details).cached_tokens
      : protocol === 'gemini' ? source.cachedContentTokenCount : source.cache_read_input_tokens;
  const cacheReadTokens = count(cacheRead) ?? 0;
  const cacheWriteTokens = (protocol === 'anthropic' ? count(source.cache_creation_input_tokens)
    : protocol === 'openai-responses' ? count(record(source.input_tokens_details).cache_write_tokens)
      : protocol === 'openai-chat' ? count(record(source.prompt_tokens_details).cache_write_tokens) : undefined) ?? 0;
  const cost = source.cost;
  return {
    inputTokens: input + (protocol === 'anthropic' ? cacheReadTokens + cacheWriteTokens : 0),
    outputTokens: output + (protocol === 'gemini' ? count(source.thoughtsTokenCount) ?? 0 : 0),
    cacheReadTokens, cacheWriteTokens,
    costUsd: typeof cost === 'number' && Number.isFinite(cost) && cost >= 0 ? cost : undefined,
  };
}

function geminiText(candidate: Frame): string {
  return list(record(candidate.content).parts).filter(part => part.thought !== true).map(part => text(part.text)).join('');
}

function completeJson(protocol: LlmProtocol, frame: Frame, emit: (value: string) => void): ProviderChatResult {
  if (frame.error || frame.type === 'error') return { completed: false };
  let body = '';
  let done = false;
  if (protocol === 'openai-chat') {
    const choice = list(frame.choices)[0] ?? {};
    const message = record(choice.message);
    body = text(message.content) + text(message.refusal);
    done = choice.finish_reason === 'stop' || (!choice.finish_reason && body.length > 0);
  } else if (protocol === 'openai-responses') {
    body = text(frame.output_text) || list(frame.output).filter(item => item.type === 'message')
      .flatMap(item => list(item.content)).map(part => part.type === 'output_text' ? text(part.text)
        : part.type === 'refusal' ? text(part.refusal) : '').join('');
    done = frame.status === 'completed' || (!frame.status && body.length > 0);
  } else if (protocol === 'anthropic') {
    body = list(frame.content).filter(part => part.type === 'text').map(part => text(part.text)).join('');
    done = frame.stop_reason === 'end_turn' || frame.stop_reason === 'stop_sequence';
  } else {
    const candidate = list(frame.candidates)[0] ?? {};
    body = geminiText(candidate);
    done = candidate.finishReason === 'STOP';
  }
  if (body) emit(body);
  return { completed: done, usage: getUsage(protocol, record(protocol === 'gemini' ? frame.usageMetadata : frame.usage)) };
}

async function readCompatibleJson(body: ReadableStream<Uint8Array>): Promise<Frame> {
  const reader = body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let length = 0;
  let buffer = '';
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return record(JSON.parse(buffer + decoder.decode()));
      length += value.byteLength;
      if (length > 256 * 1024) throw new Error('Model JSON response is too large.');
      buffer += decoder.decode(value, { stream: true });
    }
  } finally {
    await reader.cancel().catch(() => { /* The connection may already be closed. Preserve the parse outcome. */ });
    reader.releaseLock();
  }
}

export async function readProviderChat(
  protocol: LlmProtocol, response: Response, emit: (value: string) => void,
): Promise<ProviderChatResult> {
  if (!response.body) return { completed: false };
  let usage: Frame = {};
  let completed = false;
  let stopReason: unknown;
  const anthropicText = new Set<number>();
  try {
    if (!response.headers.get('content-type')?.toLowerCase().startsWith('text/event-stream')) {
      // Some compatible gateways answer a streaming request with JSON.
      return completeJson(protocol, await readCompatibleJson(response.body), emit);
    }
    for await (const { event, data } of readEventFrames(response.body)) {
      if (event === 'error') return { completed: false, usage: getUsage(protocol, usage) };
      if (data.trim() === '[DONE]') {
        completed = protocol === 'openai-chat' && stopReason === 'stop';
        break;
      }
      const frame = record(JSON.parse(data));
      const type = frame.type ?? event;
      if (frame.error || type === 'error') return { completed: false, usage: getUsage(protocol, usage) };
      if (protocol === 'openai-chat') {
        const choice = list(frame.choices)[0] ?? {};
        const delta = record(choice.delta);
        const visible = text(delta.content) + text(delta.refusal);
        if (visible) emit(visible);
        if (choice.finish_reason) stopReason = choice.finish_reason;
        if (frame.usage) usage = record(frame.usage);
      } else if (protocol === 'openai-responses') {
        if ((type === 'response.output_text.delta' || type === 'response.refusal.delta') && typeof frame.delta === 'string') emit(frame.delta);
        if (type === 'response.completed' || type === 'response.incomplete' || type === 'response.failed') {
          usage = record(record(frame.response).usage);
          completed = type === 'response.completed';
          break;
        }
      } else if (protocol === 'anthropic') {
        if (type === 'message_start') usage = record(record(frame.message).usage);
        if (type === 'content_block_start' && record(frame.content_block).type === 'text' && typeof frame.index === 'number') {
          anthropicText.add(frame.index);
          const initial = text(record(frame.content_block).text);
          if (initial) emit(initial);
        }
        if (type === 'content_block_delta' && typeof frame.index === 'number' && anthropicText.has(frame.index)
          && record(frame.delta).type === 'text_delta') emit(text(record(frame.delta).text));
        if (type === 'content_block_stop' && typeof frame.index === 'number') anthropicText.delete(frame.index);
        if (type === 'message_delta') {
          usage = { ...usage, ...record(frame.usage) };
          stopReason = record(frame.delta).stop_reason ?? stopReason;
        }
        if (type === 'message_stop') {
          completed = stopReason === 'end_turn' || stopReason === 'stop_sequence';
          break;
        }
      } else {
        const candidate = list(frame.candidates)[0] ?? {};
        const delta = geminiText(candidate);
        if (delta) emit(delta);
        if (frame.usageMetadata) usage = { ...usage, ...record(frame.usageMetadata) };
        if (candidate.finishReason) stopReason = candidate.finishReason;
      }
    }
    if (protocol === 'gemini') completed = stopReason === 'STOP';
  } catch {
    // A truncated response never turns into a second model invocation.
    completed = false;
  }
  return { completed, usage: getUsage(protocol, usage) };
}
