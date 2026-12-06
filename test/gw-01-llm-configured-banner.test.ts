import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';
import { ConversationPage } from '../web/src/pages/ConversationPage.js';
import { ProviderPoolPanel } from '../web/src/components/ProviderPoolPanel.js';
import type { PublicRuntimeSettings } from '../web/src/api/client.js';

const requireWeb = createRequire(new URL('../web/package.json', import.meta.url));
const { createElement } = requireWeb('react') as typeof import('../web/node_modules/@types/react');
const { renderToStaticMarkup } = requireWeb('react-dom/server') as typeof import('../web/node_modules/@types/react-dom/server');

describe('GW-01: LLM setup banner and keyless provider state', () => {
  const baseProps = {
    timeline: [],
    tasks: [],
    projects: [],
    approvals: [],
    livenessByTask: {},
    routingV3: true,
    approvalPolicy: 'ask' as const,
    onOpenTask: () => undefined,
    onOpenDelivery: () => undefined,
    onOpenPreferences: () => undefined,
    onQuickSetting: async () => undefined,
    onRefresh: () => undefined,
  };

  it('hides the setup banner when llmConfigured is true and shows it when false', () => {
    const configuredHtml = renderToStaticMarkup(createElement(ConversationPage, { ...baseProps, llmConfigured: true }));
    expect(configuredHtml).not.toContain('尚未配置大模型渠道');

    const unconfiguredHtml = renderToStaticMarkup(createElement(ConversationPage, { ...baseProps, llmConfigured: false }));
    expect(unconfiguredHtml).toContain('尚未配置大模型渠道');
    expect(unconfiguredHtml).toContain('前往配置');
  });

  it('labels authMode none as keyless in ProviderPoolPanel instead of unconfigured', () => {
    const settings: PublicRuntimeSettings = {
      provider: '本机 Ollama',
      protocol: 'openai-chat',
      baseUrl: 'http://127.0.0.1:11434/v1',
      hasApiKey: false,
      llmConfigured: true,
      apiKeyMasked: '',
      model: 'qwen2.5:14b',
      routerModel: 'qwen2.5:14b',
      defaultExecutor: 'pi',
      approvalPolicy: 'ask',
      providers: [{
        id: 'ollama',
        name: '本机 Ollama',
        protocol: 'openai-chat',
        baseUrl: 'http://127.0.0.1:11434/v1',
        hasApiKey: false,
        apiKeyMasked: '',
        authMode: 'none',
        defaultModel: 'qwen2.5:14b',
        models: [],
        enabled: true,
      }],
      activeChatProviderId: 'ollama',
      activeRouterProviderId: 'ollama',
      fallbackProviderId: null,
    };

    const html = renderToStaticMarkup(createElement(ProviderPoolPanel, { settings, onUpdated: () => undefined }));
    expect(html).toContain('（无鉴权，可留空）');
    expect(html).not.toContain('（未配置）');
  });
});
