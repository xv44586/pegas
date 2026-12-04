import { assertSafeProviderUrl, resolveProviderEndpoint } from '../../domain/llm-client.js';
import type { ExecutorLlmBinding } from '../adapter.js';
import { resolveStandardProviderSpec } from '../llm-binding.js';

export function resolvePiOpenAiChatBaseUrl(baseUrl: string, model: string): string {
  const url = assertSafeProviderUrl(baseUrl);
  if (url.search || url.hash) throw new Error('Use a Pi model base URL without a query or fragment.');
  return resolveProviderEndpoint('openai-chat', url.href, model).replace(/\/chat\/completions$/i, '');
}

export function buildPiModelsJson(binding: ExecutorLlmBinding): Record<string, unknown> {
  const spec = resolveStandardProviderSpec(binding);
  const modelId = binding.model.trim();
  return {
    providers: {
      [spec.providerKey]: {
        name: binding.providerName.trim() || spec.providerKey,
        baseUrl: spec.baseURL,
        api: spec.wireApi,
        apiKey: `$${spec.apiKeyEnv}`,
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
