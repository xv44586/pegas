import type { ExecutorLlmBinding } from './adapter.js';

interface StandardProviderSpec {
  providerKey: 'openai' | 'anthropic' | 'google';
  wireApi: string;
  apiKeyEnv: 'OPENAI_API_KEY' | 'ANTHROPIC_API_KEY' | 'GEMINI_API_KEY';
  baseURL: string;
}

export function resolveStandardProviderSpec(binding: ExecutorLlmBinding): StandardProviderSpec {
  const trimmed = binding.baseUrl.trim().replace(/\/+$/, '');
  if (binding.protocol === 'anthropic') {
    return {
      providerKey: 'anthropic',
      wireApi: 'anthropic-messages',
      apiKeyEnv: 'ANTHROPIC_API_KEY',
      baseURL: trimmed.replace(/\/v1$/i, ''),
    };
  }
  if (binding.protocol === 'gemini') {
    return {
      providerKey: 'google',
      wireApi: 'google-generative-ai',
      apiKeyEnv: 'GEMINI_API_KEY',
      baseURL: trimmed,
    };
  }
  return {
    providerKey: 'openai',
    wireApi: binding.protocol === 'openai-responses' ? 'openai-responses' : 'openai-completions',
    apiKeyEnv: 'OPENAI_API_KEY',
    baseURL: trimmed,
  };
}
