import React, { useEffect, useState } from 'react';
import type { MemoryItem, Project } from '@pegas/contracts';
import { getApiToken, pegasApi, setApiToken, type ExecutorHealthItem, type PublicRuntimeSettings, type UsageBreakdownRow } from '../api/client.js';
import { ProviderPoolPanel } from '../components/ProviderPoolPanel.js';
import { ProfileVersionPanel } from '../components/ProfileVersionPanel.js';
import { TelegramSettingsCard } from '../components/TelegramSettingsCard.js';

export const BriefingPage: React.FC = () => {
  const [data, setData] = useState<{ generatedAt: string; yesterdaySpendUsd: number; waitingCount: number; runningCount: number; byProject: Array<{ project: Project; running: { id: string; title: string }[]; waiting: { id: string; title: string }[]; completedRecent: { id: string; title: string }[] }> } | null>(null);
  useEffect(() => {
    pegasApi.getBriefing().then((r) => setData(r.briefing)).catch(() => setData(null));
  }, []);
  return (
    <div className="p-6 max-w-4xl mx-auto space-y-4 text-xs">
      <h2 className="text-base font-semibold">每日简报</h2>
      {data ? (
        <>
          <div className="grid grid-cols-3 gap-3">
            <div className="p-3 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800"><div className="text-slate-400">进行中任务</div><div className="text-base font-mono font-semibold mt-0.5">{data.runningCount}</div></div>
            <div className="p-3 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800"><div className="text-slate-400">等待我处理</div><div className="text-base font-mono font-semibold mt-0.5 text-amber-600">{data.waitingCount}</div></div>
            <div className="p-3 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800"><div className="text-slate-400">近 24h 费用</div><div className="text-base font-mono font-semibold mt-0.5">${Number(data.yesterdaySpendUsd ?? 0).toFixed(4)}</div></div>
          </div>
          <div className="space-y-2.5">
            {data.byProject.map((bp) => (
              <div key={bp.project.id} className="rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 p-4 space-y-1.5">
                <div className="font-semibold text-sm">{bp.project.name}</div>
                <div className="text-slate-500">进行中 {bp.running.length} · 等待 {bp.waiting.length} · 近 24h 完成 {bp.completedRecent.length}</div>
              </div>
            ))}
            {data.byProject.length === 0 && <div className="text-slate-400">暂无活跃项目进展（先在「项目」页登记项目即可按项目聚合简报）。</div>}
          </div>
        </>
      ) : (
        <div className="text-xs text-slate-400">连接本地 Pegas 服务后自动加载每日简报。</div>
      )}
    </div>
  );
};

export const ProjectsPage: React.FC<{ projects: Project[]; onRefresh: () => void }> = ({ projects, onRefresh }) => {
  const [name, setName] = useState('');
  const [path, setPath] = useState('');

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!name.trim()) return;
    const now = new Date().toISOString();
    await pegasApi.upsertProject({
      id: `proj-${Date.now()}`,
      name: name.trim(),
      description: '',
      workspacePaths: path.trim() ? [{ alias: 'main', path: path.trim(), isPrimary: true }] : [],
      worktreeBootstrapCmd: null,
      defaultExecutor: 'mock',
      mergePolicy: 'manual',
      allowedConnectionIds: [],
      archivedAt: null,
      createdAt: now,
      updatedAt: now,
    });
    setName('');
    setPath('');
    onRefresh();
  };

  return (
    <div className="p-6 max-w-4xl mx-auto space-y-4">
      <h2 className="text-base font-semibold">项目管理 ({projects.length})</h2>
      <form onSubmit={handleCreate} className="flex flex-wrap gap-2 p-3 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 text-xs">
        <input value={name} onChange={(e) => setName(e.target.value)} placeholder="项目名称（如 智能玩具服务端）" className="flex-1 min-w-[180px] rounded-lg border border-slate-200 dark:border-slate-700 bg-transparent px-3 py-1.5" />
        <input value={path} onChange={(e) => setPath(e.target.value)} placeholder="主仓库路径（如 ~/Projects/smart-toy-server）" className="flex-1 min-w-[220px] rounded-lg border border-slate-200 dark:border-slate-700 bg-transparent px-3 py-1.5 font-mono" />
        <button type="submit" className="px-3.5 py-1.5 rounded-lg bg-slate-900 dark:bg-indigo-500 text-white font-medium">登记项目</button>
      </form>
      <div className="grid gap-3 md:grid-cols-2">
        {projects.map((p) => (
          <div key={p.id} className="rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 p-4 space-y-1.5 text-xs">
            <div className="flex items-center justify-between">
              <span className="font-semibold text-sm">{p.name}</span>
              <span className="font-mono text-[10px] px-1.5 py-0.5 rounded bg-slate-100 dark:bg-slate-800">{p.mergePolicy}</span>
            </div>
            <div className="text-slate-500">{p.description || '暂无简介'}</div>
            <div className="font-mono text-[11px] text-slate-400">{p.workspacePaths.map((w) => w.path).join(', ') || '无绑定目录'}</div>
          </div>
        ))}
      </div>
    </div>
  );
};

export const UsagePage: React.FC = () => {
  const [days, setDays] = useState<1 | 7 | 30>(7);
  const [dim, setDim] = useState<'project' | 'model' | 'source' | 'executor'>('model');
  const [rows, setRows] = useState<UsageBreakdownRow[]>([]);
  const [loading, setLoading] = useState(true);
  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    pegasApi.getUsage(days, dim)
      .then((r) => {
        if (!cancelled) setRows(r.rows ?? []);
      })
      .catch(() => {
        if (!cancelled) setRows([]);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [days, dim]);
  const totalTok = rows.reduce((s, r) => s + Number(r.totalTokens ?? (r.inputTokens + r.outputTokens)), 0);
  const totalIn = rows.reduce((s, r) => s + Number(r.inputTokens ?? 0), 0);
  const totalOut = rows.reduce((s, r) => s + Number(r.outputTokens ?? 0), 0);
  const totalCost = rows.reduce((s, r) => s + Number(r.estimatedCostUsd ?? 0), 0);
  return (
    <div className="p-6 max-w-4xl mx-auto space-y-4 text-xs">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-base font-semibold">模型用量统计</h2>
        <div className="flex flex-wrap items-center gap-2">
          <div className="flex gap-1">
            {([1, 7, 30] as const).map((d) => (
              <button key={d} type="button" onClick={() => setDays(d)} className={`px-2 py-1 rounded-lg ${days === d ? 'bg-slate-900 text-white dark:bg-indigo-500' : 'bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700'}`}>
                近 {d} 天
              </button>
            ))}
          </div>
          <div className="flex gap-1">
            {([['model', '模型'], ['project', '项目'], ['source', '来源'], ['executor', '执行器']] as const).map(([d, label]) => (
              <button key={d} type="button" onClick={() => setDim(d)} className={`px-2.5 py-1 rounded-lg ${dim === d ? 'bg-slate-900 text-white dark:bg-indigo-500' : 'bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700'}`}>
                {label}
              </button>
            ))}
          </div>
        </div>
      </div>
      <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
        <div className="p-3 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800"><div className="text-slate-400">总 Token</div><div className="text-base font-mono font-semibold mt-0.5">{totalTok.toLocaleString()}</div></div>
        <div className="p-3 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800"><div className="text-slate-400">Input</div><div className="text-base font-mono font-semibold mt-0.5">{totalIn.toLocaleString()}</div></div>
        <div className="p-3 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800"><div className="text-slate-400">Output</div><div className="text-base font-mono font-semibold mt-0.5">{totalOut.toLocaleString()}</div></div>
        <div className="p-3 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800"><div className="text-slate-400">预估费用</div><div className="text-base font-mono font-semibold mt-0.5">${totalCost.toFixed(4)}</div></div>
      </div>
      <div className="rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 overflow-x-auto">
        <table className="w-full min-w-[620px] text-left">
          <thead className="bg-slate-50 dark:bg-slate-800/60 text-[11px] text-slate-500">
            <tr><th className="px-4 py-2">{dim === 'project' ? '项目 / 维度' : '维度'}</th><th className="px-4 py-2">Input</th><th className="px-4 py-2">Output</th><th className="px-4 py-2">Cache Hit</th><th className="px-4 py-2">Cost (USD)</th></tr>
          </thead>
          <tbody className="divide-y divide-slate-100 dark:divide-slate-800 font-mono">
            {rows.map((r) => (
              <tr key={r.key}>
                <td className="px-4 py-2 font-sans">
                  <div className="font-medium text-slate-700 dark:text-slate-200">{r.label ?? r.key}</div>
                  {dim === 'project' && r.projectName && <div className="mt-0.5 font-mono text-[10px] text-slate-400">{r.key}</div>}
                </td>
                <td className="px-4 py-2">{Number(r.inputTokens ?? 0).toLocaleString()}</td>
                <td className="px-4 py-2">{Number(r.outputTokens ?? 0).toLocaleString()}</td>
                <td className="px-4 py-2">{Number(r.cacheReadTokens ?? 0).toLocaleString()}</td>
                <td className="px-4 py-2">${Number(r.estimatedCostUsd ?? 0).toFixed(4)}</td>
              </tr>
            ))}
            {!loading && rows.length === 0 && <tr><td colSpan={5} className="px-4 py-6 text-center text-slate-400 font-sans">暂无用量记录</td></tr>}
            {loading && <tr><td colSpan={5} className="px-4 py-6 text-center text-slate-400 font-sans">正在加载用量统计…</td></tr>}
          </tbody>
        </table>
      </div>
    </div>
  );
};

export const SettingsPage: React.FC<{ onSettingsSaved?: () => void }> = ({ onSettingsSaved }) => {
  const [token, setToken] = useState(getApiToken());
  const [settings, setSettings] = useState<PublicRuntimeSettings | null>(null);
  const [executors, setExecutors] = useState<ExecutorHealthItem[]>([]);
  const [caps, setCaps] = useState<Array<{ name: string; status: string; path: string | null }>>([]);
  const [memories, setMemories] = useState<MemoryItem[]>([]);
  const [newMem, setNewMem] = useState('');
  const [execMsg, setExecMsg] = useState('');

  const loadAll = () => {
    pegasApi.getSettings().then((r) => {
      setSettings(r.settings);
      setExecutors(r.executors);
    }).catch(() => undefined);
    pegasApi.listCapabilities().then((r) => setCaps(r.items)).catch(() => setCaps([]));
    pegasApi.listMemories().then((r) => setMemories(r.items)).catch(() => setMemories([]));
  };

  useEffect(() => {
    loadAll();
  }, []);

  const setDefaultExec = async (id: string) => {
    const res = await pegasApi.updateSettings({ defaultExecutor: id });
    setSettings(res.settings);
    setExecMsg(`✓ 已将默认执行器切换为 ${id}（新任务立即生效）`);
    onSettingsSaved?.();
  };

  return (
    <div className="p-6 max-w-4xl mx-auto space-y-4 text-xs">
      <h2 className="text-base font-semibold">模型渠道池、执行器与能力设置</h2>

      <ProviderPoolPanel
        settings={settings}
        onUpdated={(s) => {
          setSettings(s);
          onSettingsSaved?.();
        }}
      />

      <div className="rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 p-4 space-y-2.5">
        <div className="flex items-center justify-between gap-2"><span className="font-semibold text-sm">执行器状态与默认执行器（当前：<code className="font-mono text-indigo-600 dark:text-indigo-400">{settings?.defaultExecutor ?? 'builtin'}</code>）</span>{execMsg && <span className="text-[11px] text-emerald-600 dark:text-emerald-400">{execMsg}</span>}</div>
        <div className="grid gap-2 md:grid-cols-3">
          {[...executors]
            .sort((a, b) => {
              const rank = (x: { id: string; ok: boolean }) => (x.id === 'builtin' ? 2 : x.ok ? 0 : 1);
              return rank(a) - rank(b);
            })
            .map((ex) => (
            <button
              key={ex.id}
              type="button"
              onClick={() => void setDefaultExec(ex.id)}
              className={`p-3 rounded-xl border text-left transition ${settings?.defaultExecutor === ex.id ? 'border-indigo-500 bg-indigo-50/50 dark:bg-indigo-950/30' : 'border-slate-200 dark:border-slate-800'}`}
            >
              <div className="flex items-center justify-between">
                <span className="font-mono font-semibold">
                  {ex.id}
                  {ex.id === 'builtin' ? <span className="ml-1 text-[10px] font-normal text-slate-400">(内置兜底)</span> : null}
                  {settings?.defaultExecutor === ex.id ? <span className="ml-1 text-[10px] text-indigo-600 dark:text-indigo-300">✓ 当前默认</span> : null}
                </span>
                <span className={`text-[10px] px-1.5 py-0.5 rounded ${ex.ok ? 'bg-emerald-50 text-emerald-700 dark:bg-emerald-950 dark:text-emerald-300' : 'bg-slate-100 text-slate-500 dark:bg-slate-800'}`}>
                  {ex.ok ? '可用' : '未安装'}
                </span>
              </div>
              <div className="text-[10px] text-slate-500 mt-1 truncate">{ex.detail ?? (ex.ok ? 'ready' : 'not found')}</div>
            </button>
          ))}
        </div>
      </div>

      <TelegramSettingsCard />

      <ProfileVersionPanel />

      <div className="rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 p-4 space-y-2">
        <div className="font-semibold">本地 API Token</div>
        <div className="flex gap-2">
          <input type="password" value={token} onChange={(e) => setToken(e.target.value)} placeholder="粘贴 .env 中的 PEGAS_API_TOKEN" className="flex-1 rounded-lg border border-slate-200 dark:border-slate-700 bg-transparent px-3 py-1.5 font-mono" />
          <button type="button" onClick={() => { setApiToken(token); loadAll(); }} className="px-3.5 py-1.5 rounded-lg bg-slate-900 dark:bg-indigo-500 text-white font-medium">保存并重连</button>
        </div>
      </div>

      <div className="rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 p-4 space-y-2.5">
        <div className="font-semibold text-sm">长期记忆 (~/.pegas/memory/pinned.md)</div>
        <div className="flex gap-2">
          <input value={newMem} onChange={(e) => setNewMem(e.target.value)} placeholder="新增一条常驻偏好或规则（保存后自动原子渲染 pinned.md）" className="flex-1 rounded-lg border border-slate-200 dark:border-slate-700 bg-transparent px-3 py-1.5" />
          <button type="button" onClick={() => { if (!newMem.trim()) return; void pegasApi.addMemory(newMem.trim(), 'user').then(() => { setNewMem(''); loadAll(); }); }} className="px-3.5 py-1.5 rounded-lg bg-slate-900 dark:bg-indigo-500 text-white font-medium">添加记忆</button>
        </div>
        <div className="space-y-1.5">
          {memories.map((m) => (
            <div key={m.id} className="flex items-center justify-between gap-2 p-2 rounded-lg bg-slate-50 dark:bg-slate-800/60">
              <span className="text-slate-700 dark:text-slate-200"><span className="font-mono text-[10px] text-indigo-500 mr-1.5">[{m.category}]</span>{m.content}</span>
              <button type="button" onClick={() => void pegasApi.deleteMemory(m.id).then(loadAll)} className="text-[11px] text-rose-500 hover:underline shrink-0">删除</button>
            </div>
          ))}
          {memories.length === 0 && <div className="text-slate-400">暂无常驻记忆</div>}
        </div>
      </div>

      <div className="rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 p-4 space-y-2">
        <div className="font-semibold">受管工具箱 (~/.pegas/tools)</div>
        {caps.map((c) => (
          <div key={c.name} className="flex items-center justify-between py-1.5 border-b last:border-0 border-slate-100 dark:border-slate-800">
            <span className="font-mono">{c.name}</span>
            <span className="text-slate-500">{c.status} {c.path ? `· ${c.path}` : ''}</span>
          </div>
        ))}
        {caps.length === 0 && <div className="text-slate-400">暂无已登记受管工具</div>}
      </div>
    </div>
  );
};
