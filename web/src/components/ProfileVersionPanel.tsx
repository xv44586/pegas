import React, { useCallback, useEffect, useState } from 'react';
import type { RoleProfileSummaryV25 } from '@pegas/contracts';
import { pegasApi } from '../api/client.js';

export const ProfileVersionPanel: React.FC = () => {
  const [profiles, setProfiles] = useState<RoleProfileSummaryV25[]>([]);
  const [expandedDiff, setExpandedDiff] = useState<string | null>(null);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [draft, setDraft] = useState('');
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null);

  const load = useCallback(() => {
    pegasApi.listProfiles().then((r) => setProfiles(r.profiles ?? [])).catch(() => undefined);
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  const handleSave = async (id: string) => {
    if (busy) return;
    setBusy(true);
    setNotice(null);
    try {
      await pegasApi.updateProfile(id, draft);
      setEditingId(null);
      setNotice({ kind: 'ok', text: `✓ 已保存 ${id}.md 覆写配置并记录 base 版本。` });
      load();
    } catch (err) {
      setNotice({ kind: 'error', text: err instanceof Error ? err.message : '保存失败' });
    } finally {
      setBusy(false);
    }
  };

  const handleResolve = async (id: string, action: 'keep_user' | 'adopt_default') => {
    if (busy) return;
    setBusy(true);
    setNotice(null);
    try {
      await pegasApi.resolveProfileDefault(id, action);
      setExpandedDiff(null);
      if (action === 'adopt_default' && editingId === id) {
        setEditingId(null);
      }
      setNotice({
        kind: 'ok',
        text: action === 'adopt_default' ? `✓ 已采用 ${id} 最新内置默认模板。` : `✓ 已保留 ${id} 自定义修改并同步 base 基线。`,
      });
      load();
    } catch (err) {
      setNotice({ kind: 'error', text: err instanceof Error ? err.message : '操作失败' });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 p-4 space-y-3">
      <div className="flex items-center justify-between gap-2">
        <div>
          <div className="font-semibold text-sm">Role Profiles 模板与版本追踪 (~/.pegas/profiles)</div>
          <div className="text-[11px] text-slate-500 mt-0.5">
            未修改的内置角色随版本自动更新；已自定义的角色在上游模板升级时标记 <code className="px-1 rounded bg-amber-50 dark:bg-amber-950 text-amber-700 dark:text-amber-300">Default updated</code> 并展示 diff。
          </div>
        </div>
        {notice && (
          <span className={`text-[11px] shrink-0 ${notice.kind === 'error' ? 'text-rose-600 dark:text-rose-400' : 'text-emerald-600 dark:text-emerald-400'}`}>
            {notice.text}
          </span>
        )}
      </div>

      <div className="space-y-2">
        {profiles.map((p) => (
          <div key={p.id} className="p-3 rounded-xl border border-slate-200/80 dark:border-slate-800 bg-slate-50/50 dark:bg-slate-800/30 space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="font-mono font-semibold text-xs">{p.id}.md</span>
                  {p.baseVersion && (
                    <span className="text-[10px] px-1.5 py-0.5 rounded bg-slate-100 dark:bg-slate-800 text-slate-500 font-mono">
                      base {p.baseVersion === 'legacy' ? 'legacy' : `v${p.baseVersion}`}
                    </span>
                  )}
                  {p.isCustomized && (
                    <span className="text-[10px] px-1.5 py-0.5 rounded bg-indigo-50 dark:bg-indigo-950 text-indigo-600 dark:text-indigo-300">
                      已自定义
                    </span>
                  )}
                  {p.defaultUpdated && (
                    <span className="text-[10px] px-1.5 py-0.5 rounded bg-amber-100 dark:bg-amber-950 text-amber-800 dark:text-amber-300 font-semibold">
                      Default updated (v{p.latestDefaultVersion})
                    </span>
                  )}
                </div>
                <div className="text-[11px] text-slate-500 mt-0.5">{p.description}</div>
              </div>
              <div className="flex items-center gap-1.5 text-[11px]">
                {p.defaultUpdated && (
                  <button
                    type="button"
                    onClick={() => setExpandedDiff(expandedDiff === p.id ? null : p.id)}
                    className="px-2.5 py-1 rounded-lg bg-amber-50 dark:bg-amber-950 text-amber-800 dark:text-amber-200 border border-amber-200 dark:border-amber-800"
                  >
                    {expandedDiff === p.id ? '收起 Diff' : '查看 Diff'}
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => {
                    if (editingId === p.id) {
                      setEditingId(null);
                    } else {
                      setEditingId(p.id);
                      setDraft(p.content);
                    }
                  }}
                  className="px-2.5 py-1 rounded-lg border border-slate-200 dark:border-slate-700"
                >
                  {editingId === p.id ? '取消' : '编辑'}
                </button>
              </div>
            </div>

            {expandedDiff === p.id && p.defaultUpdated && (
              <div className="space-y-2 pt-2 border-t border-slate-200/70 dark:border-slate-700/70">
                <div className="font-mono text-[11px] max-h-48 overflow-auto rounded-lg bg-slate-950 text-slate-200 p-2.5 space-y-0.5">
                  {p.diffLines.map((line, idx) => (
                    <div
                      key={idx}
                      className={
                        line.kind === 'add'
                          ? 'text-emerald-300 bg-emerald-950/50 px-1'
                          : line.kind === 'remove'
                            ? 'text-rose-300 bg-rose-950/50 px-1'
                            : 'text-slate-400 px-1'
                      }
                    >
                      {line.kind === 'add' ? '+ ' : line.kind === 'remove' ? '- ' : '  '}
                      {line.text}
                    </div>
                  ))}
                </div>
                <div className="flex justify-end gap-2 text-[11px]">
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void handleResolve(p.id, 'keep_user')}
                    className="px-3 py-1 rounded-lg border border-slate-300 dark:border-slate-600 disabled:opacity-50"
                  >
                    保留我的修改
                  </button>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void handleResolve(p.id, 'adopt_default')}
                    className="px-3 py-1 rounded-lg bg-slate-900 dark:bg-indigo-500 text-white font-medium disabled:opacity-50"
                  >
                    采用新版默认
                  </button>
                </div>
              </div>
            )}

            {editingId === p.id && (
              <div className="space-y-2 pt-2 border-t border-slate-200/70 dark:border-slate-700/70">
                <textarea
                  value={draft}
                  onChange={(e) => setDraft(e.target.value)}
                  rows={8}
                  className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 p-2.5 font-mono text-[11px]"
                />
                <div className="flex justify-end">
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void handleSave(p.id)}
                    className="px-3 py-1 rounded-lg bg-slate-900 dark:bg-indigo-500 text-white text-[11px] font-medium disabled:opacity-50"
                  >
                    保存覆写
                  </button>
                </div>
              </div>
            )}
          </div>
        ))}
        {profiles.length === 0 && <div className="text-slate-400">暂无 Role Profile</div>}
      </div>
    </div>
  );
};
