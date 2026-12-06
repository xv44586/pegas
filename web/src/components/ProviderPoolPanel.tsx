import React, { useEffect, useState } from 'react';
import {
  pegasApi,
  type LlmAuthMode,
  type LlmProtocol,
  type PublicProviderProfile,
  type PublicRuntimeSettings,
} from '../api/client.js';

const PRESETS: Array<{ label: string; protocol: LlmProtocol; authMode: LlmAuthMode; baseUrl: string; model: string }> = [
  { label: 'Magpie 本地网关', protocol: 'openai-chat', authMode: 'bearer', baseUrl: 'http://127.0.0.1:3425/v1', model: 'deepseek/deepseek-chat' },
  { label: 'DeepSeek', protocol: 'openai-chat', authMode: 'bearer', baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-chat' },
  { label: 'Anthropic Claude', protocol: 'anthropic', authMode: 'x-api-key', baseUrl: 'https://api.anthropic.com/v1', model: 'claude-sonnet-4-20250514' },
  { label: 'OpenAI', protocol: 'openai-chat', authMode: 'bearer', baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o-mini' },
  { label: 'Google Gemini', protocol: 'gemini', authMode: 'x-goog-api-key', baseUrl: 'https://generativelanguage.googleapis.com/v1beta', model: 'gemini-2.5-flash' },
  { label: 'OpenRouter', protocol: 'openai-chat', authMode: 'bearer', baseUrl: 'https://openrouter.ai/api/v1', model: 'anthropic/claude-sonnet-4' },
  { label: '本机 Ollama', protocol: 'openai-chat', authMode: 'none', baseUrl: 'http://127.0.0.1:11434/v1', model: 'qwen2.5:14b' },
];

export const ProviderPoolPanel: React.FC<{
  settings: PublicRuntimeSettings | null;
  onUpdated: (s: PublicRuntimeSettings) => void;
}> = ({ settings, onUpdated }) => {
  const [providers, setProviders] = useState<PublicProviderProfile[]>(() => settings?.providers ?? []);
  const [selectedId, setSelectedId] = useState(() => settings?.activeChatProviderId ?? settings?.providers[0]?.id ?? 'default');
  const [activeChatId, setActiveChatId] = useState(() => settings?.activeChatProviderId ?? 'default');
  const [fallbackId, setFallbackId] = useState<string>(() => settings?.fallbackProviderId ?? '');
  const [apiKeyDrafts, setApiKeyDrafts] = useState<Record<string, string>>({});
  const [saveMsg, setSaveMsg] = useState('');
  const [fetchedModels, setFetchedModels] = useState<string[]>([]);
  const [fetchingModels, setFetchingModels] = useState(false);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<{ ok: boolean; latencyMs: number; resolvedUrl: string; model: string; reply?: string; error?: string } | null>(null);

  useEffect(() => {
    if (!settings) return;
    setProviders(settings.providers);
    setActiveChatId(settings.activeChatProviderId);
    setFallbackId(settings.fallbackProviderId ?? '');
    if (!settings.providers.some((p) => p.id === selectedId) && settings.providers[0]) {
      setSelectedId(settings.providers[0].id);
    }
  }, [settings]);

  const current = providers.find((p) => p.id === selectedId) ?? providers[0];
  const savedProvider = settings?.providers.find((p) => p.id === current?.id);
  const endpointChanged = !!(savedProvider && current
    && (savedProvider.baseUrl !== current.baseUrl.trim() || savedProvider.protocol !== current.protocol));

  const patchCurrent = (patch: Partial<PublicProviderProfile>) => {
    if (!current) return;
    setProviders((prev) => prev.map((p) => {
      if (p.id !== current.id) return p;
      const next = { ...p, ...patch };
      if (next.baseUrl.trim() !== p.baseUrl.trim() || next.protocol !== p.protocol || next.defaultModel.trim() !== p.defaultModel.trim()) {
        next.visionModel = null;
      }
      return next;
    }));
  };

  const addProvider = () => {
    const id = `prov-${Date.now().toString().slice(-4)}`;
    const item: PublicProviderProfile = {
      id,
      name: `渠道 ${providers.length + 1}`,
      protocol: 'openai-chat',
      baseUrl: 'https://api.openai.com/v1',
      hasApiKey: false,
      apiKeyMasked: '',
      authMode: 'bearer',
      defaultModel: 'gpt-4o-mini',
      models: [],
      enabled: true,
    };
    setProviders((prev) => [...prev, item]);
    setSelectedId(id);
    setFetchedModels([]);
    setTestResult(null);
  };

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaveMsg('');
    try {
      const payloadProviders = providers.map((p) => ({
        id: p.id,
        name: p.name,
        protocol: p.protocol,
        baseUrl: p.baseUrl,
        apiKey: apiKeyDrafts[p.id] ?? undefined,
        authMode: p.authMode,
        defaultModel: p.defaultModel,
        visionModel: p.visionModel,
        models: p.models,
        enabled: p.enabled,
      }));
      const activeProf = providers.find((p) => p.id === activeChatId) ?? providers[0];
      const res = await pegasApi.updateSettings({
        providers: payloadProviders,
        activeChatProviderId: activeChatId,
        activeRouterProviderId: activeChatId,
        fallbackProviderId: fallbackId || null,
        model: activeProf?.defaultModel,
      });
      setApiKeyDrafts({});
      onUpdated(res.settings);
      setSaveMsg('已保存到本地 SQLite 并热生效');
    } catch (err) {
      setSaveMsg(`保存失败：${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const handleTest = async () => {
    if (!current) return;
    setTesting(true);
    setTestResult(null);
    try {
      const res = await pegasApi.testLlm({
        providerId: current.id,
        protocol: current.protocol,
        baseUrl: current.baseUrl,
        apiKey: apiKeyDrafts[current.id] || undefined,
        authMode: current.authMode,
        model: current.defaultModel,
      });
      setTestResult(res);
    } catch (err) {
      setTestResult({ ok: false, latencyMs: 0, resolvedUrl: current.baseUrl, model: current.defaultModel, error: err instanceof Error ? err.message : String(err) });
    } finally {
      setTesting(false);
    }
  };

  const handleFetchModels = async () => {
    if (!current) return;
    setFetchingModels(true);
    try {
      const res = await pegasApi.fetchModels({
        providerId: current.id,
        protocol: current.protocol,
        baseUrl: current.baseUrl,
        apiKey: apiKeyDrafts[current.id] || undefined,
        authMode: current.authMode,
        model: current.defaultModel,
      });
      if (res.ok && res.models.length > 0) {
        setFetchedModels(res.models);
        patchCurrent({ models: res.models });
        setSaveMsg(`已拉取 ${res.models.length} 个可用模型`);
      } else {
        setSaveMsg(`拉取模型失败：${res.error ?? '未返回模型列表'}`);
      }
    } finally {
      setFetchingModels(false);
    }
  };

  if (!current) return null;

  return (
    <form onSubmit={(e) => void handleSave(e)} className="rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 p-4 space-y-3.5 text-xs">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <div className="font-semibold text-sm">多协议大模型渠道池（参考 Magpie 设计）</div>
          <div className="text-[11px] text-slate-500">支持 OpenAI Chat / Responses、Anthropic、Gemini 与 Magpie 本地网关，自动归一化 URL 并支持主备容灾。</div>
        </div>
        <button type="button" onClick={addProvider} className="px-2.5 py-1 rounded-lg bg-indigo-50 text-indigo-700 dark:bg-indigo-950 dark:text-indigo-300 font-medium">
          + 添加渠道
        </button>
      </div>

      <div className="flex flex-wrap gap-1.5">
        {providers.map((p) => (
          <button
            key={p.id}
            type="button"
            onClick={() => { setSelectedId(p.id); setFetchedModels(p.models); setTestResult(null); }}
            className={`px-2.5 py-1 rounded-lg border text-[11px] font-medium ${selectedId === p.id ? 'bg-slate-900 text-white border-slate-900 dark:bg-indigo-500 dark:border-indigo-500' : 'border-slate-200 dark:border-slate-700'}`}
          >
            {p.name} {activeChatId === p.id ? '★' : ''}
          </button>
        ))}
      </div>

      <div className="flex flex-wrap gap-1.5">
        {PRESETS.map((pr) => (
          <button
            key={pr.label}
            type="button"
            onClick={() => patchCurrent({ name: pr.label, protocol: pr.protocol, authMode: pr.authMode, baseUrl: pr.baseUrl, defaultModel: pr.model })}
            className="px-2 py-0.5 rounded bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 text-[10px]"
          >
            预设: {pr.label}
          </button>
        ))}
      </div>

      <div className="grid gap-3 md:grid-cols-2">
        <label className="space-y-1">
          <span className="text-[11px] text-slate-500">渠道名称</span>
          <input value={current.name} onChange={(e) => patchCurrent({ name: e.target.value })} className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-transparent px-3 py-1.5" />
        </label>
        <div className="grid grid-cols-2 gap-2">
          <label className="space-y-1">
            <span className="text-[11px] text-slate-500">API 协议</span>
            <select value={current.protocol} onChange={(e) => patchCurrent({ protocol: e.target.value as LlmProtocol })} className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-2 py-1.5 font-mono">
              <option value="openai-chat">openai-chat</option>
              <option value="openai-responses">openai-responses</option>
              <option value="anthropic">anthropic</option>
              <option value="gemini">gemini</option>
            </select>
          </label>
          <label className="space-y-1">
            <span className="text-[11px] text-slate-500">鉴权 Header</span>
            <select value={current.authMode ?? 'bearer'} onChange={(e) => patchCurrent({ authMode: e.target.value as LlmAuthMode })} className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-2 py-1.5 font-mono">
              <option value="bearer">Bearer Token</option>
              <option value="x-api-key">x-api-key</option>
              <option value="x-goog-api-key">x-goog-api-key</option>
              <option value="none">无鉴权(本地)</option>
            </select>
          </label>
        </div>

        <label className="space-y-1">
          <span className="text-[11px] text-slate-500">Base URL（支持裸域名、/v1 或完整端点）</span>
          <input value={current.baseUrl} onChange={(e) => patchCurrent({ baseUrl: e.target.value })} className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-transparent px-3 py-1.5 font-mono" />
        </label>

        <label className="space-y-1">
          <span className="text-[11px] text-slate-500">
            API Key {current.hasApiKey ? <span className="text-emerald-600 font-mono">（已存 {current.apiKeyMasked}）</span> : current.authMode === 'none' ? <span className="text-slate-500">（无鉴权，可留空）</span> : <span className="text-amber-600">（未配置）</span>}
          </span>
          <input
            type="password"
            value={apiKeyDrafts[current.id] ?? ''}
            onChange={(e) => setApiKeyDrafts((prev) => ({ ...prev, [current.id]: e.target.value }))}
            placeholder={current.hasApiKey ? '留空保持当前 Key' : current.authMode === 'none' ? '无鉴权模式可留空' : 'sk-...'}
            className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-transparent px-3 py-1.5 font-mono"
          />
        </label>

        <label className="space-y-1">
          <span className="text-[11px] text-slate-500">默认模型 (Model ID)</span>
          <div className="flex gap-1.5">
            <input value={current.defaultModel} onChange={(e) => patchCurrent({ defaultModel: e.target.value })} className="flex-1 rounded-lg border border-slate-200 dark:border-slate-700 bg-transparent px-3 py-1.5 font-mono" />
            <button type="button" onClick={() => void handleFetchModels()} disabled={fetchingModels} className="px-2.5 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800 shrink-0">
              {fetchingModels ? '拉取中...' : '拉取模型'}
            </button>
          </div>
          {fetchedModels.length > 0 && (
            <select onChange={(e) => e.target.value && patchCurrent({ defaultModel: e.target.value })} value={current.defaultModel} className="w-full mt-1 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-2 py-1 font-mono text-[11px]">
              <option value="">从已拉取的 {fetchedModels.length} 个模型中选择...</option>
              {fetchedModels.map((m) => <option key={m} value={m}>{m}</option>)}
            </select>
          )}
        </label>

        {current.protocol === 'openai-chat' && (current.authMode ?? 'bearer') === 'bearer'
          && !Object.keys(current.customHeaders ?? {}).length && (
          <label className="flex min-h-11 items-center gap-2">
            <input type="checkbox"
              checked={!!current.visionModel && current.visionModel === current.defaultModel.trim()}
              disabled={endpointChanged || !current.defaultModel.trim()}
              onChange={(event) => patchCurrent({ visionModel: event.target.checked ? current.defaultModel.trim() : null })}
              className="h-4 w-4 shrink-0 disabled:cursor-not-allowed disabled:opacity-50" />
            <span>
              <span className="block">允许此模型读取事项图片</span>
              <span className="block text-[11px] text-slate-500 dark:text-slate-400">
                {endpointChanged ? '请先保存连接地址，再启用读图。' : '事项读取图片时，Pegas 会把图片发送给这个模型渠道。'}
              </span>
            </span>
          </label>
        )}

        <div className="grid grid-cols-2 gap-2">
          <label className="space-y-1">
            <span className="text-[11px] text-slate-500">当前主用渠道</span>
            <select value={activeChatId} onChange={(e) => setActiveChatId(e.target.value)} className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-2 py-1.5">
              {providers.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
            </select>
          </label>
          <label className="space-y-1">
            <span className="text-[11px] text-slate-500">容灾备用渠道 (Fallback)</span>
            <select value={fallbackId} onChange={(e) => setFallbackId(e.target.value)} className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-2 py-1.5">
              <option value="">不启用容灾</option>
              {providers.filter((p) => p.id !== activeChatId).map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
            </select>
          </label>
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-2 pt-1">
        <button type="submit" className="px-4 py-1.5 rounded-lg bg-slate-900 dark:bg-indigo-500 text-white font-medium">保存渠道池配置</button>
        <button type="button" onClick={() => void handleTest()} disabled={testing} className="px-3.5 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800 font-medium">
          {testing ? '直测中...' : '测试当前渠道连通性'}
        </button>
        {saveMsg && <span className="text-[11px] text-emerald-600 dark:text-emerald-400">{saveMsg}</span>}
      </div>

      {testResult && (
        <div className={`p-2.5 rounded-xl text-[11px] font-mono space-y-1 ${testResult.ok ? 'bg-emerald-50 dark:bg-emerald-950/50 text-emerald-700 dark:text-emerald-300' : 'bg-rose-50 dark:bg-rose-950/50 text-rose-700 dark:text-rose-300'}`}>
          <div>{testResult.ok ? `✓ 连通成功 (${testResult.latencyMs}ms · ${testResult.model})：${testResult.reply ?? 'OK'}` : `✗ 连通失败 (${testResult.latencyMs}ms)：${testResult.error}`}</div>
          <div className="opacity-75 break-all">实际请求端点：{testResult.resolvedUrl}</div>
        </div>
      )}
    </form>
  );
};
