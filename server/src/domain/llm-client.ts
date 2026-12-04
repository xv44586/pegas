import { ChatStreamRejected, readProviderChat } from '../llm/provider-chat-stream.js';

export type LlmProtocol = 'openai-chat' | 'openai-responses' | 'anthropic' | 'gemini';
export type LlmAuthMode = 'bearer' | 'x-api-key' | 'x-goog-api-key' | 'none';

export interface ChatCompletionMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export interface LlmCompletionResult {
  content: string;
  provider: string;
  model: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  estimatedCostUsd: number;
  resolvedUrl?: string;
}

export interface LlmClient {
  completeJson(messages: ChatCompletionMessage[]): Promise<LlmCompletionResult>;
  completeText?(messages: ChatCompletionMessage[]): Promise<LlmCompletionResult>;
}

export interface UniversalLlmConfig {
  protocol: LlmProtocol;
  baseUrl: string;
  apiKey: string;
  provider: string;
  model: string;
  authMode?: LlmAuthMode;
  customHeaders?: Record<string, string>;
  timeoutMs?: number;
}

const BLOCKED_METADATA_HOSTS = new Set(['169.254.169.254', 'metadata.google.internal', '100.100.100.200']);

export function assertSafeProviderUrl(rawUrl: string): URL {
  const parsed = new URL(rawUrl.trim());
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('Only http/https provider URLs are allowed.');
  }
  if (parsed.username || parsed.password) {
    throw new Error('Embedded URL credentials are forbidden.');
  }
  if (BLOCKED_METADATA_HOSTS.has(parsed.hostname.toLowerCase())) {
    throw new Error('Cloud metadata hosts are blocked (SSRF guard).');
  }
  return parsed;
}

export function resolveProviderEndpoint(protocol: LlmProtocol, rawBaseUrl: string, model: string): string {
  const url = assertSafeProviderUrl(rawBaseUrl);
  const href = url.href.replace(/\/+$/, '');
  const path = url.pathname.replace(/\/+$/, '');

  if (protocol === 'openai-chat') {
    if (/\/chat\/completions$/i.test(path)) return href;
    if (/\/v\d+(?:alpha\d*|beta\d*)?$/i.test(path)) return `${href}/chat/completions`;
    return `${href}/v1/chat/completions`;
  }
  if (protocol === 'openai-responses') {
    if (/\/responses$/i.test(path)) return href;
    if (/\/v\d+(?:alpha\d*|beta\d*)?$/i.test(path)) return `${href}/responses`;
    return `${href}/v1/responses`;
  }
  if (protocol === 'anthropic') {
    if (/\/messages$/i.test(path)) return href;
    if (/\/v\d+$/i.test(path)) return `${href}/messages`;
    return `${href}/v1/messages`;
  }
  // gemini
  if (/:generateContent$/i.test(path)) return href;
  const safeModel = encodeURIComponent(model || 'gemini-2.5-flash');
  if (/\/v1beta\/models$/i.test(path)) return `${href}/${safeModel}:generateContent`;
  if (/\/v1beta$/i.test(path)) return `${href}/models/${safeModel}:generateContent`;
  return `${href}/v1beta/models/${safeModel}:generateContent`;
}

export function resolveModelsEndpoint(protocol: LlmProtocol, rawBaseUrl: string): string {
  const url = assertSafeProviderUrl(rawBaseUrl);
  const href = url.href.replace(/\/+$/, '');
  const stripped = href
    .replace(/\/chat\/completions$/i, '')
    .replace(/\/responses$/i, '')
    .replace(/\/messages$/i, '');
  const path = new URL(stripped).pathname.replace(/\/+$/, '');
  if (protocol === 'gemini') {
    return /\/v1beta$/i.test(path) ? `${stripped}/models` : `${stripped}/v1beta/models`;
  }
  if (/\/models$/i.test(path)) return stripped;
  if (/\/v\d+(?:alpha\d*|beta\d*)?$/i.test(path)) return `${stripped}/models`;
  return `${stripped}/v1/models`;
}

function buildAuthHeaders(cfg: UniversalLlmConfig): Record<string, string> {
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    ...(cfg.customHeaders ?? {}),
  };
  const key = cfg.apiKey.trim();
  const mode: LlmAuthMode =
    cfg.authMode ?? (cfg.protocol === 'anthropic' ? 'x-api-key' : cfg.protocol === 'gemini' ? 'x-goog-api-key' : 'bearer');
  if (cfg.protocol === 'anthropic' && !headers['anthropic-version']) {
    headers['anthropic-version'] = '2023-06-01';
  }
  if (key && mode !== 'none') {
    if (mode === 'bearer') headers.authorization = `Bearer ${key}`;
    else if (mode === 'x-api-key') headers['x-api-key'] = key;
    else if (mode === 'x-goog-api-key') headers['x-goog-api-key'] = key;
  }
  return headers;
}

export class UniversalLlmClient implements LlmClient {
  constructor(private readonly cfg: UniversalLlmConfig) {
    assertSafeProviderUrl(cfg.baseUrl);
  }

  async completeJson(messages: ChatCompletionMessage[]): Promise<LlmCompletionResult> {
    return this.#call(messages, true);
  }

  async completeText(messages: ChatCompletionMessage[]): Promise<LlmCompletionResult> {
    return this.#call(messages, false);
  }

  async streamChat(messages: ChatCompletionMessage[], emit: (text: string) => void) {
    const { protocol, model, baseUrl } = this.cfg;
    const endpoint = new URL(resolveProviderEndpoint(protocol, baseUrl, model));
    const payload = this.#buildPayload(messages, false);
    if (protocol === 'gemini') {
      endpoint.pathname = endpoint.pathname.replace(/:generateContent$/u, ':streamGenerateContent');
      endpoint.searchParams.set('alt', 'sse');
    } else {
      payload.stream = true;
      if (protocol === 'openai-chat') payload.stream_options = { include_usage: true };
    }
    const response = await fetch(endpoint, {
      method: 'POST', redirect: 'error',
      headers: { ...buildAuthHeaders(this.cfg), accept: 'text/event-stream, application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(this.cfg.timeoutMs ?? 30_000),
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => { /* Keep the provider rejection if cleanup also fails. */ });
      throw new ChatStreamRejected(response.status);
    }
    return readProviderChat(protocol, response, emit);
  }

  async listModels(): Promise<{ models: string[]; resolvedUrl: string }> {
    const endpoint = resolveModelsEndpoint(this.cfg.protocol, this.cfg.baseUrl);
    const res = await fetch(endpoint, {
      method: 'GET',
      redirect: 'follow',
      headers: buildAuthHeaders(this.cfg),
      signal: AbortSignal.timeout(this.cfg.timeoutMs ?? 15_000),
    });
    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      throw new Error(`HTTP ${res.status} at ${endpoint}${errText ? `: ${errText.slice(0, 180)}` : ''}`);
    }
    const data = (await res.json()) as {
      data?: Array<{ id?: string }>;
      models?: Array<{ id?: string; name?: string }>;
    };
    const rawList = data.data ?? data.models ?? [];
    const models = rawList
      .map((m) => (m.id ?? ('name' in m && typeof m.name === 'string' ? m.name.replace(/^models\//, '') : '')).trim())
      .filter((id) => id.length > 0);
    return { models: Array.from(new Set(models)).slice(0, 200), resolvedUrl: endpoint };
  }

  async #call(messages: ChatCompletionMessage[], jsonMode: boolean, allowPlainRetry = true): Promise<LlmCompletionResult> {
    const endpoint = resolveProviderEndpoint(this.cfg.protocol, this.cfg.baseUrl, this.cfg.model);
    const payload = this.#buildPayload(messages, jsonMode, !allowPlainRetry);
    const res = await fetch(endpoint, {
      method: 'POST',
      redirect: 'follow',
      headers: buildAuthHeaders(this.cfg),
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(this.cfg.timeoutMs ?? 30_000),
    });
    if (!res.ok) {
      if (jsonMode && allowPlainRetry && (res.status === 400 || res.status === 422)) {
        // Many OpenAI-compatible gateways/reasoning models reject response_format or temperature=0; retry once in plain prompt mode.
        return this.#call(messages, false, false);
      }
      const errText = await res.text().catch(() => '');
      throw new Error(`HTTP ${res.status} at ${endpoint}${errText ? `: ${errText.slice(0, 240)}` : ''}`);
    }
    const raw = (await res.json()) as Record<string, unknown>;
    return { ...this.#parseResponse(raw, jsonMode), resolvedUrl: endpoint };
  }

  #buildPayload(messages: ChatCompletionMessage[], jsonMode: boolean, minimalCompatibility = false): Record<string, unknown> {
    const sysText = messages.filter((m) => m.role === 'system').map((m) => m.content).join('\n\n');
    const nonSys = messages.filter((m) => m.role !== 'system');

    if (this.cfg.protocol === 'anthropic') {
      return {
        model: this.cfg.model,
        max_tokens: 2048,
        ...(sysText ? { system: sysText } : {}),
        messages: nonSys.map((m) => ({ role: m.role === 'assistant' ? 'assistant' : 'user', content: m.content })),
      };
    }
    if (this.cfg.protocol === 'gemini') {
      return {
        ...(sysText ? { systemInstruction: { parts: [{ text: sysText }] } } : {}),
        contents: nonSys.map((m) => ({
          role: m.role === 'assistant' ? 'model' : 'user',
          parts: [{ text: m.content }],
        })),
        ...(jsonMode ? { generationConfig: { responseMimeType: 'application/json' } } : {}),
      };
    }
    if (this.cfg.protocol === 'openai-responses') {
      return {
        model: this.cfg.model,
        ...(sysText ? { instructions: sysText } : {}),
        input: nonSys.map((m) => ({ role: m.role, content: m.content })),
      };
    }
    if (minimalCompatibility) {
      return { model: this.cfg.model, messages };
    }
    return {
      model: this.cfg.model,
      temperature: jsonMode ? 0 : 0.4,
      ...(jsonMode ? { response_format: { type: 'json_object' } } : {}),
      messages,
    };
  }

  #parseResponse(data: Record<string, unknown>, jsonMode: boolean): LlmCompletionResult {
    let content = '';
    let inputTokens = 0;
    let outputTokens = 0;
    let cacheReadTokens = 0;

    if (this.cfg.protocol === 'anthropic') {
      const blocks = (data.content as Array<{ type?: string; text?: string }> | undefined) ?? [];
      content = blocks.filter((b) => b.type === 'text').map((b) => b.text ?? '').join('');
      const usage = data.usage as { input_tokens?: number; output_tokens?: number; cache_read_input_tokens?: number } | undefined;
      inputTokens = Number(usage?.input_tokens ?? 0);
      outputTokens = Number(usage?.output_tokens ?? 0);
      cacheReadTokens = Number(usage?.cache_read_input_tokens ?? 0);
    } else if (this.cfg.protocol === 'gemini') {
      const cands = (data.candidates as Array<{ content?: { parts?: Array<{ text?: string }> } }> | undefined) ?? [];
      content = cands[0]?.content?.parts?.map((p) => p.text ?? '').join('') ?? '';
      const um = data.usageMetadata as { promptTokenCount?: number; candidatesTokenCount?: number; cachedContentTokenCount?: number } | undefined;
      inputTokens = Number(um?.promptTokenCount ?? 0);
      outputTokens = Number(um?.candidatesTokenCount ?? 0);
      cacheReadTokens = Number(um?.cachedContentTokenCount ?? 0);
    } else if (this.cfg.protocol === 'openai-responses') {
      if (typeof data.output_text === 'string') {
        content = data.output_text;
      } else {
        const out = (data.output as Array<{ content?: Array<{ text?: string }> }> | undefined) ?? [];
        content = out.flatMap((o) => o.content ?? []).map((c) => c.text ?? '').join('');
      }
      const usage = data.usage as { input_tokens?: number; output_tokens?: number } | undefined;
      inputTokens = Number(usage?.input_tokens ?? 0);
      outputTokens = Number(usage?.output_tokens ?? 0);
    } else {
      const choices = (data.choices as Array<{ message?: { content?: string } }> | undefined) ?? [];
      content = choices[0]?.message?.content ?? (jsonMode ? '{}' : '');
      const usage = data.usage as { prompt_tokens?: number; completion_tokens?: number; prompt_tokens_details?: { cached_tokens?: number } } | undefined;
      inputTokens = Number(usage?.prompt_tokens ?? 0);
      outputTokens = Number(usage?.completion_tokens ?? 0);
      cacheReadTokens = Number(usage?.prompt_tokens_details?.cached_tokens ?? 0);
    }

    return {
      content,
      provider: this.cfg.provider,
      model: this.cfg.model,
      inputTokens,
      outputTokens,
      cacheReadTokens,
      estimatedCostUsd: Number(((inputTokens * 0.15 + outputTokens * 0.6) / 1_000_000).toFixed(6)),
    };
  }
}

export class OpenAiCompatibleLlmClient extends UniversalLlmClient {
  constructor(baseUrl: string, apiKey: string, provider: string, model: string) {
    super({ protocol: 'openai-chat', baseUrl, apiKey, provider, model });
  }
}
