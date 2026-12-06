import { SessionPrivacyRedactor } from '../llm/privacy-redact.js';
import { ChatStreamRedactor } from '../llm/chat-stream-redactor.js';
import { ChatStreamRejected } from '../llm/provider-chat-stream.js';
import { calculateTieredCostUsd } from '../llm/usage-ledger.js';
import type { OpsRepository } from '../storage/repositories/ops-repo.js';
import { isApprovalPolicy, type ApprovalPolicy } from './workspace-policy.js';
export type { ApprovalPolicy } from './workspace-policy.js';
import {
  assertSafeProviderUrl,
  resolveProviderEndpoint,
  UniversalLlmClient,
  type ChatCompletionMessage,
  type LlmAuthMode,
  type LlmCompletionResult,
  type LlmProtocol,
} from './llm-client.js';

export interface StoredProviderProfile {
  id: string;
  name: string;
  protocol: LlmProtocol;
  baseUrl: string;
  apiKey: string;
  authMode?: LlmAuthMode;
  customHeaders?: Record<string, string>;
  defaultModel: string;
  visionModel?: string | null;
  models: string[];
  enabled: boolean;
}

export interface PublicProviderProfile extends Omit<StoredProviderProfile, 'apiKey'> {
  hasApiKey: boolean;
  apiKeyMasked: string;
}

export interface StoredTelegramSettings {
  enabled: boolean;
  botToken: string;
  allowedUserId: string;
  proxyUrl?: string;
  apiBaseUrl?: string;
  notifyBriefing: boolean;
  notifyApproval: boolean;
  notifyDelivery: boolean;
}

export interface PublicTelegramSettings extends Omit<StoredTelegramSettings, 'botToken'> {
  hasBotToken: boolean;
  botTokenMasked: string;
}

export interface StoredRuntimeSettings {
  providers: StoredProviderProfile[];
  activeChatProviderId: string;
  chatModel: string;
  activeRouterProviderId: string;
  routerModel: string;
  fallbackProviderId: string | null;
  defaultExecutor: string;
  approvalPolicy?: ApprovalPolicy;
}

export interface PublicRuntimeSettings {
  provider: string;
  protocol: LlmProtocol;
  baseUrl: string;
  hasApiKey: boolean;
  llmConfigured: boolean;
  apiKeyMasked: string;
  model: string;
  routerModel: string;
  defaultExecutor: string;
  approvalPolicy: ApprovalPolicy;
  providers: PublicProviderProfile[];
  activeChatProviderId: string;
  activeRouterProviderId: string;
  fallbackProviderId: string | null;
}

export interface ProviderTestDraft {
  providerId?: string;
  protocol?: LlmProtocol;
  baseUrl?: string;
  apiKey?: string;
  authMode?: LlmAuthMode;
  customHeaders?: Record<string, string>;
  model?: string;
}

const KV_KEY = 'settings.runtime.v2';
const LEGACY_KV_KEY = 'settings.runtime';
const TG_KV_KEY = 'settings.telegram.v1';

function maskSecret(key: string): string {
  const trimmed = key.trim();
  if (!trimmed) return '';
  if (trimmed.length <= 8) return '••••';
  return `${trimmed.slice(0, 4)}••••${trimmed.slice(-4)}`;
}

function isLocalGatewayUrl(rawUrl: string): boolean {
  try {
    const { hostname } = new URL(rawUrl.trim());
    const host = hostname.toLowerCase().replace(/^\[|\]$/g, '');
    if (host === 'localhost' || host === '::1' || host.endsWith('.local')) return true;
    const parts = host.split('.').map(Number);
    if (parts.length === 4 && parts.every((n) => Number.isInteger(n) && n >= 0 && n <= 255)) {
      const [a, b] = parts;
      if (a === 127 || a === 10) return true;
      if (a === 192 && b === 168) return true;
      if (a === 172 && b !== undefined && b >= 16 && b <= 31) return true;
    }
    return false;
  } catch {
    return false;
  }
}

export function isProviderConfigured(profile: StoredProviderProfile, model = profile.defaultModel): boolean {
  const baseUrl = profile.baseUrl.trim();
  const effectiveModel = model.trim() || profile.defaultModel.trim();
  if (!baseUrl || !effectiveModel) return false;
  if (profile.apiKey.trim().length > 0) return true;
  if (profile.authMode === 'none') return true;
  if (Object.values(profile.customHeaders ?? {}).some((value) => value.trim().length > 0)) return true;
  return isLocalGatewayUrl(baseUrl);
}

function toPublicProvider(p: StoredProviderProfile): PublicProviderProfile {
  const { apiKey, ...rest } = p;
  return { ...rest, hasApiKey: apiKey.trim().length > 0, apiKeyMasked: maskSecret(apiKey) };
}

export class SettingsService {
  constructor(
    private readonly ops: OpsRepository,
    private readonly env: NodeJS.ProcessEnv = process.env,
    private readonly defaultExecutorOverride?: StoredRuntimeSettings['defaultExecutor'],
  ) {}

  getStored(): StoredRuntimeSettings {
    const v2 = this.ops.getKv<StoredRuntimeSettings>(KV_KEY);
    if (v2 && Array.isArray(v2.providers) && v2.providers.length > 0) {
      return {
        ...v2,
        defaultExecutor: this.defaultExecutorOverride ?? v2.defaultExecutor,
        approvalPolicy: v2.approvalPolicy === undefined ? 'ask' : isApprovalPolicy(v2.approvalPolicy) ? v2.approvalPolicy : 'read_only',
      };
    }
    const legacy = this.ops.getKv<Record<string, string>>(LEGACY_KV_KEY) ?? {};
    const defaultProv: StoredProviderProfile = {
      id: 'default',
      name: legacy.provider ?? 'Default Provider',
      protocol: 'openai-chat',
      baseUrl: legacy.baseUrl ?? this.env.PEGAS_LLM_BASE_URL ?? 'https://api.openai.com/v1',
      apiKey: legacy.apiKey ?? this.env.PEGAS_LLM_API_KEY ?? '',
      defaultModel: legacy.model ?? this.env.PEGAS_LLM_MODEL ?? 'gpt-4o-mini',
      models: [legacy.model ?? this.env.PEGAS_LLM_MODEL ?? 'gpt-4o-mini'],
      enabled: true,
    };
    return {
      providers: [defaultProv],
      activeChatProviderId: defaultProv.id,
      chatModel: defaultProv.defaultModel,
      activeRouterProviderId: defaultProv.id,
      routerModel: legacy.routerModel ?? defaultProv.defaultModel,
      fallbackProviderId: null,
      defaultExecutor: this.defaultExecutorOverride ?? legacy.defaultExecutor ?? 'pi',
      approvalPolicy: 'ask',
    };
  }

  getActiveProvider(role: 'chat' | 'router' = 'chat'): { profile: StoredProviderProfile; model: string } {
    const s = this.getStored();
    const targetId = role === 'router' ? s.activeRouterProviderId : s.activeChatProviderId;
    const found = s.providers.find((p) => p.id === targetId) ?? s.providers[0]!;
    const model = (role === 'router' ? s.routerModel : s.chatModel) || found.defaultModel;
    return { profile: found, model };
  }

  getPublic(): PublicRuntimeSettings {
    const s = this.getStored();
    const { profile, model } = this.getActiveProvider('chat');
    return {
      provider: profile.name,
      protocol: profile.protocol,
      baseUrl: profile.baseUrl,
      hasApiKey: profile.apiKey.trim().length > 0,
      llmConfigured: isProviderConfigured(profile, model),
      apiKeyMasked: maskSecret(profile.apiKey),
      model,
      routerModel: s.routerModel,
      defaultExecutor: s.defaultExecutor,
      approvalPolicy: s.approvalPolicy ?? 'ask',
      providers: s.providers.map(toPublicProvider),
      activeChatProviderId: s.activeChatProviderId,
      activeRouterProviderId: s.activeRouterProviderId,
      fallbackProviderId: s.fallbackProviderId,
    };
  }

  update(patch: {
    provider?: string;
    protocol?: LlmProtocol;
    baseUrl?: string;
    apiKey?: string;
    authMode?: LlmAuthMode;
    customHeaders?: Record<string, string>;
    model?: string;
    routerModel?: string;
    defaultExecutor?: string;
    approvalPolicy?: ApprovalPolicy;
    providers?: Array<Partial<StoredProviderProfile> & { id: string }>;
    activeChatProviderId?: string;
    activeRouterProviderId?: string;
    fallbackProviderId?: string | null;
  }): PublicRuntimeSettings {
    if (patch.approvalPolicy !== undefined && !isApprovalPolicy(patch.approvalPolicy)) {
      throw new Error('权限档位无效。请选择只读探索、常规审批或工作区自动。');
    }
    const cur = this.getStored();
    let nextProviders = [...cur.providers];

    if (Array.isArray(patch.providers) && patch.providers.length > 0) {
      nextProviders = patch.providers.map((incoming) => {
        const prev = cur.providers.find((x) => x.id === incoming.id);
        const baseUrl = (incoming.baseUrl ?? prev?.baseUrl ?? 'https://api.openai.com/v1').trim();
        const protocol = incoming.protocol ?? prev?.protocol ?? 'openai-chat';
        const defaultModel = (incoming.defaultModel ?? prev?.defaultModel ?? 'gpt-4o-mini').trim();
        const endpointChanged = prev && (baseUrl !== prev.baseUrl || protocol !== prev.protocol);
        const visionModel = incoming.visionModel === undefined ? prev?.visionModel : incoming.visionModel;
        assertSafeProviderUrl(baseUrl);
        return {
          id: incoming.id,
          name: (incoming.name ?? prev?.name ?? incoming.id).trim(),
          protocol,
          baseUrl,
          apiKey: incoming.apiKey !== undefined && incoming.apiKey.trim().length > 0 ? incoming.apiKey.trim() : (prev?.apiKey ?? ''),
          authMode: incoming.authMode ?? prev?.authMode,
          customHeaders: incoming.customHeaders ?? prev?.customHeaders,
          defaultModel,
          visionModel: !endpointChanged && protocol === 'openai-chat' && defaultModel && visionModel === defaultModel ? defaultModel : null,
          models: incoming.models ?? prev?.models ?? [],
          enabled: incoming.enabled ?? prev?.enabled ?? true,
        };
      });
    } else if (patch.baseUrl !== undefined || patch.apiKey !== undefined || patch.protocol !== undefined || patch.provider !== undefined
      || patch.model !== undefined || patch.authMode !== undefined || patch.customHeaders !== undefined) {
      const activeIdx = Math.max(0, nextProviders.findIndex((p) => p.id === cur.activeChatProviderId));
      const prev = nextProviders[activeIdx]!;
      const nextUrl = (patch.baseUrl ?? prev.baseUrl).trim();
      assertSafeProviderUrl(nextUrl);
      nextProviders[activeIdx] = {
        ...prev,
        name: (patch.provider ?? prev.name).trim() || prev.name,
        protocol: patch.protocol ?? prev.protocol,
        baseUrl: nextUrl,
        visionModel: nextUrl === prev.baseUrl && (patch.protocol ?? prev.protocol) === prev.protocol
          && (patch.model ?? prev.defaultModel).trim() === prev.defaultModel ? prev.visionModel : null,
        apiKey: patch.apiKey !== undefined && patch.apiKey.trim().length > 0 ? patch.apiKey.trim() : prev.apiKey,
        authMode: patch.authMode ?? prev.authMode,
        customHeaders: patch.customHeaders ?? prev.customHeaders,
        defaultModel: (patch.model ?? prev.defaultModel).trim() || prev.defaultModel,
      };
    }

    const activeChatId = patch.activeChatProviderId ?? cur.activeChatProviderId;
    const activeChat = nextProviders.find((p) => p.id === activeChatId) ?? nextProviders[0]!;
    const activeRouterId = patch.activeRouterProviderId ?? cur.activeRouterProviderId;
    const activeRouter = nextProviders.find((p) => p.id === activeRouterId) ?? activeChat;
    const previousRouter = cur.providers.find((p) => p.id === cur.activeRouterProviderId);
    const useRouterDefault = patch.activeRouterProviderId !== undefined
      || activeRouter.id !== previousRouter?.id
      || cur.routerModel === previousRouter?.defaultModel;
    const routerModel = patch.routerModel ?? (useRouterDefault ? activeRouter.defaultModel : cur.routerModel);

    const next: StoredRuntimeSettings = {
      providers: nextProviders,
      activeChatProviderId: activeChat.id,
      chatModel: (patch.model ?? cur.chatModel ?? activeChat.defaultModel).trim() || activeChat.defaultModel,
      activeRouterProviderId: activeRouter.id,
      routerModel: routerModel?.trim() || activeRouter.defaultModel,
      fallbackProviderId: patch.fallbackProviderId !== undefined ? patch.fallbackProviderId : cur.fallbackProviderId,
      defaultExecutor: this.defaultExecutorOverride ?? ((patch.defaultExecutor ?? cur.defaultExecutor).trim() || cur.defaultExecutor),
      approvalPolicy: patch.approvalPolicy ?? cur.approvalPolicy ?? 'ask',
    };
    this.ops.setKv(KV_KEY, next);
    return this.getPublic();
  }

  createClientFromProfile(profile: StoredProviderProfile, modelOverride?: string): UniversalLlmClient {
    return new UniversalLlmClient({
      protocol: profile.protocol,
      baseUrl: profile.baseUrl,
      apiKey: profile.apiKey,
      provider: profile.name,
      model: modelOverride || profile.defaultModel,
      authMode: profile.authMode,
      customHeaders: profile.customHeaders,
    });
  }

  createChatClient(): UniversalLlmClient {
    const { profile, model } = this.getActiveProvider('chat');
    return this.createClientFromProfile(profile, model);
  }

  createRouterClient(): UniversalLlmClient {
    const { profile, model } = this.getActiveProvider('router');
    return this.createClientFromProfile(profile, model);
  }

  async completeChatWithFallback(messages: ChatCompletionMessage[]): Promise<LlmCompletionResult> {
    return this.#completeSlotWithFallback('chat', messages);
  }

  async streamChat(messages: ChatCompletionMessage[], emit: (text: string) => void) {
    const redactor = new SessionPrivacyRedactor();
    const buffered = new ChatStreamRedactor(redactor);
    const safeMessages = messages.map(message => ({ ...message, content: redactor.redact(message.content) }));
    const stored = this.getStored();
    let { profile, model } = this.getActiveProvider('chat');
    let content = '';
    const publish = (safe: string) => {
      if (!safe) return;
      content += safe;
      emit(safe);
    };
    const request = () => this.createClientFromProfile(profile, model).streamChat(safeMessages, text => publish(buffered.push(text)));
    let result;
    try {
      result = await request();
    } catch (error) {
      const fallback = stored.providers.find(provider => provider.id === stored.fallbackProviderId && provider.enabled && provider.id !== profile.id);
      if (!fallback || !(error instanceof ChatStreamRejected) || ![400, 401, 403, 404, 405, 415, 422, 429].includes(error.status)) throw error;
      profile = fallback;
      model = fallback.defaultModel;
      result = await request();
    }
    if (result.completed) publish(buffered.finish());
    const usage = result.usage;
    const estimatedCostUsd = usage?.costUsd ?? (usage && !usage.cacheWriteTokens ? calculateTieredCostUsd({
      model, uncachedInputTokens: Math.max(0, usage.inputTokens - usage.cacheReadTokens),
      outputTokens: usage.outputTokens, cacheReadTokens: usage.cacheReadTokens,
    }) : null);
    return { content, completed: result.completed, provider: profile.name, model, usage, estimatedCostUsd };
  }

  async completeRouterWithFallback(messages: ChatCompletionMessage[]): Promise<LlmCompletionResult> {
    return this.#completeSlotWithFallback('router', messages);
  }

  async #completeSlotWithFallback(
    slot: 'chat' | 'router',
    messages: ChatCompletionMessage[],
  ): Promise<LlmCompletionResult> {
    const s = this.getStored();
    const primary = this.getActiveProvider(slot);
    const redactor = new SessionPrivacyRedactor();
    const safeMessages = messages.map((m) => ({ ...m, content: redactor.redact(m.content) }));
    const enrich = (res: LlmCompletionResult): LlmCompletionResult => {
      const safeContent = redactor.redact(res.content);
      if (res.estimatedCostUsd > 0) return { ...res, content: safeContent };
      const calc = calculateTieredCostUsd({
        model: res.model,
        uncachedInputTokens: Math.max(0, res.inputTokens - res.cacheReadTokens),
        outputTokens: res.outputTokens,
        cacheReadTokens: res.cacheReadTokens,
      });
      return { ...res, content: safeContent, estimatedCostUsd: calc ?? 0 };
    };
    try {
      return enrich(await this.createClientFromProfile(primary.profile, primary.model).completeText(safeMessages));
    } catch (primaryErr) {
      if (s.fallbackProviderId && s.fallbackProviderId !== primary.profile.id) {
        const fb = s.providers.find((p) => p.id === s.fallbackProviderId && p.enabled);
        if (fb) {
          return enrich(await this.createClientFromProfile(fb, fb.defaultModel).completeText(safeMessages));
        }
      }
      throw primaryErr;
    }
  }

  #resolveDraft(draft?: ProviderTestDraft): { profile: StoredProviderProfile; model: string } {
    const s = this.getStored();
    const base = (draft?.providerId ? s.providers.find((p) => p.id === draft.providerId) : null) ?? this.getActiveProvider('chat').profile;
    const profile: StoredProviderProfile = {
      ...base,
      protocol: draft?.protocol ?? base.protocol,
      baseUrl: (draft?.baseUrl ?? base.baseUrl).trim(),
      apiKey: draft?.apiKey && draft.apiKey.trim().length > 0 ? draft.apiKey.trim() : base.apiKey,
      authMode: draft?.authMode ?? base.authMode,
      customHeaders: draft?.customHeaders ?? base.customHeaders,
    };
    const model = (draft?.model ?? s.chatModel ?? profile.defaultModel).trim() || profile.defaultModel;
    return { profile, model };
  }

  async testConnection(draft?: ProviderTestDraft): Promise<{
    ok: boolean;
    latencyMs: number;
    protocol: LlmProtocol;
    resolvedUrl: string;
    model: string;
    reply?: string;
    error?: string;
  }> {
    const t0 = Date.now();
    const { profile, model } = this.#resolveDraft(draft);
    let resolvedUrl = profile.baseUrl;
    try {
      resolvedUrl = resolveProviderEndpoint(profile.protocol, profile.baseUrl, model);
      const client = this.createClientFromProfile(profile, model);
      const res = await client.completeText([
        { role: 'system', content: 'Reply concisely with OK.' },
        { role: 'user', content: 'Ping' },
      ]);
      return { ok: true, latencyMs: Date.now() - t0, protocol: profile.protocol, resolvedUrl, model: res.model, reply: res.content.slice(0, 120) };
    } catch (err) {
      return {
        ok: false,
        latencyMs: Date.now() - t0,
        protocol: profile.protocol,
        resolvedUrl,
        model,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  async fetchModels(draft?: ProviderTestDraft): Promise<{ ok: boolean; models: string[]; resolvedUrl: string; error?: string }> {
    const { profile, model } = this.#resolveDraft(draft);
    try {
      const client = this.createClientFromProfile(profile, model);
      const res = await client.listModels();
      return { ok: true, models: res.models, resolvedUrl: res.resolvedUrl };
    } catch (err) {
      return { ok: false, models: [], resolvedUrl: profile.baseUrl, error: err instanceof Error ? err.message : String(err) };
    }
  }

  getTelegramStored(): StoredTelegramSettings {
    const saved = this.ops.getKv<StoredTelegramSettings>(TG_KV_KEY);
    if (saved) {
      return {
        ...saved,
        proxyUrl: saved.proxyUrl ?? (this.env.PEGAS_TELEGRAM_PROXY ?? '').trim(),
        apiBaseUrl: saved.apiBaseUrl ?? '',
      };
    }
    const envToken = (this.env.PEGAS_TELEGRAM_BOT_TOKEN ?? '').trim();
    const envChat = (this.env.PEGAS_TELEGRAM_ALLOWED_USER_ID ?? '').trim();
    return {
      enabled: Boolean(envToken && envChat),
      botToken: envToken,
      allowedUserId: envChat,
      proxyUrl: (this.env.PEGAS_TELEGRAM_PROXY ?? '').trim(),
      apiBaseUrl: '',
      notifyBriefing: true,
      notifyApproval: true,
      notifyDelivery: true,
    };
  }

  getTelegramPublic(): PublicTelegramSettings {
    const s = this.getTelegramStored();
    const { botToken, ...rest } = s;
    return {
      ...rest,
      hasBotToken: botToken.trim().length > 0,
      botTokenMasked: maskSecret(botToken),
    };
  }

  updateTelegram(patch: Partial<StoredTelegramSettings>): PublicTelegramSettings {
    const cur = this.getTelegramStored();
    const next: StoredTelegramSettings = {
      enabled: patch.enabled ?? cur.enabled,
      botToken: patch.botToken !== undefined && patch.botToken.trim().length > 0 ? patch.botToken.trim() : cur.botToken,
      allowedUserId: patch.allowedUserId !== undefined ? patch.allowedUserId.trim() : cur.allowedUserId,
      proxyUrl: patch.proxyUrl !== undefined ? patch.proxyUrl.trim() : (cur.proxyUrl ?? ''),
      apiBaseUrl: patch.apiBaseUrl !== undefined ? patch.apiBaseUrl.trim() : (cur.apiBaseUrl ?? ''),
      notifyBriefing: patch.notifyBriefing ?? cur.notifyBriefing,
      notifyApproval: patch.notifyApproval ?? cur.notifyApproval,
      notifyDelivery: patch.notifyDelivery ?? cur.notifyDelivery,
    };
    this.ops.setKv(TG_KV_KEY, next);
    return this.getTelegramPublic();
  }
}
