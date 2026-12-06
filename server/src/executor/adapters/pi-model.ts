import { assertSafeProviderUrl, resolveProviderEndpoint } from '../../domain/llm-client.js';
import type { ExecutorLlmBinding } from '../adapter.js';
import { resolveStandardProviderSpec } from '../llm-binding.js';

const HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const CONTROL_CHAR_RE = /[\r\n\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/;
const FORBIDDEN_CUSTOM_HEADERS = new Set([
  // Hop-by-hop headers (RFC 9110 §7.6.1)
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'proxy-connection',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  // Auth-override and framing/routing headers
  'authorization',
  'x-api-key',
  'x-goog-api-key',
  'host',
  'content-length',
  'content-type',
]);

export function validatePiCustomHeaders(headers: Record<string, string> | undefined): Record<string, string> | undefined {
  if (!headers) return undefined;
  const entries = Object.entries(headers);
  if (entries.length === 0) return undefined;
  const validated: Record<string, string> = {};
  for (const [rawName, rawValue] of entries) {
    const name = rawName.trim();
    if (!name || !HEADER_NAME_RE.test(name)) {
      throw new Error(`Invalid custom header name: ${JSON.stringify(rawName)}`);
    }
    if (FORBIDDEN_CUSTOM_HEADERS.has(name.toLowerCase())) {
      throw new Error(`Forbidden custom header: ${name}`);
    }
    if (typeof rawValue !== 'string' || CONTROL_CHAR_RE.test(rawValue)) {
      throw new Error(`Invalid custom header value for ${name}.`);
    }
    validated[name] = rawValue;
  }
  return validated;
}

export function resolvePiBaseUrl(protocol: ExecutorLlmBinding['protocol'], baseUrl: string, model: string): string {
  const url = assertSafeProviderUrl(baseUrl);
  if (url.search || url.hash) throw new Error('Use a Pi model base URL without a query or fragment.');
  if (protocol === 'openai-chat') {
    return resolveProviderEndpoint('openai-chat', url.href, model).replace(/\/chat\/completions$/i, '');
  }
  if (protocol === 'openai-responses') {
    return resolveProviderEndpoint('openai-responses', url.href, model).replace(/\/responses$/i, '');
  }
  if (protocol === 'anthropic') {
    return url.href.replace(/\/+$/, '').replace(/\/v1$/i, '');
  }
  return url.href.replace(/\/+$/, '');
}

export function resolvePiOpenAiChatBaseUrl(baseUrl: string, model: string): string {
  return resolvePiBaseUrl('openai-chat', baseUrl, model);
}

export function buildPiModelsJson(binding: ExecutorLlmBinding): Record<string, unknown> {
  const spec = resolveStandardProviderSpec(binding);
  const modelId = binding.model.trim();
  const headers = validatePiCustomHeaders(binding.customHeaders);
  return {
    providers: {
      [spec.providerKey]: {
        name: binding.providerName.trim() || spec.providerKey,
        baseUrl: spec.baseURL,
        api: spec.wireApi,
        apiKey: `$${spec.apiKeyEnv}`,
        ...(headers ? { headers } : {}),
        models: [
          {
            id: modelId,
            name: modelId,
            ...(binding.visionEnabled ? { input: ['text', 'image'] } : {}),
          },
        ],
      },
    },
  };
}
