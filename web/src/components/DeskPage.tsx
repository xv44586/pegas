import React, { useCallback, useEffect, useState } from 'react';
import type { AutomationDispatchMode, ObserveAuditLog } from '@pegas/contracts';
import { pegasApi } from '../api/client.js';

interface DeskSnapView {
  desk_id: string;
  subdir: string;
  status: string;
  progress?: string | null;
  last_note?: string | null;
  updated_at: number;
}

interface DeskItemView {
  id: string;
  name: string;
  dir_path: string;
  role_id: string;
  trigger_mode: 'poll' | 'fs_watch';
  interval_min: number;
  approval_policy: 'deny_on_prompt' | 'ask_human';
  dispatch_mode: AutomationDispatchMode;
  enabled: number;
  snapshots?: DeskSnapView[];
}

export const DeskPage: React.FC<{ onPromoted?: () => void }> = ({ onPromoted }) => {
  const [desks, setDesks] = useState<DeskItemView[]>([]);
  const [observeLogs, setObserveLogs] = useState<ObserveAuditLog[]>([]);
  const [name, setName] = useState('');
  const [dirPath, setDirPath] = useState('');
  const [roleId, setRoleId] = useState('general');
  const [triggerMode, setTriggerMode] = useState<'poll' | 'fs_watch'>('poll');
  const [approvalPolicy, setApprovalPolicy] = useState<'deny_on_prompt' | 'ask_human'>('deny_on_prompt');
  const [dispatchMode, setDispatchMode] = useState<AutomationDispatchMode>('observe');
  const [msg, setMsg] = useState<string | null>(null);

  const load = useCallback(() => {
    pegasApi.listDesks().then((r) => setDesks(r.desks as unknown as DeskItemView[])).catch(() => undefined);
    pegasApi.listObserveLogs('desk').then((r) => setObserveLogs(r.logs ?? [])).catch(() => undefined);
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!name.trim() || !dirPath.trim()) return;
    setMsg(null);
    try {
      await pegasApi.createDesk({
        name: name.trim(),
        dir_path: dirPath.trim(),
        role_id: roleId,
        trigger_mode: triggerMode,
        approval_policy: approvalPolicy,
        dispatch_mode: dispatchMode,
        enabled: true,
      });
      setName('');
      setDirPath('');
      setMsg(dispatchMode === 'observe' ? '书桌已创建（默认 observe 试跑模式，确认命中日志后再切换为 auto）。' : '书桌已创建，放置 DESK.md 即可按规则自动巡检。');
      load();
    } catch (err) {
      setMsg(err instanceof Error ? err.message : '创建失败');
    }
  };

  const handleTrigger = async (id: string) => {
    setMsg('正在巡检书桌...');
    try {
      const r = await pegasApi.triggerDesk(id, true);
      setMsg(
        !r.ok
          ? (r.reason ?? '巡检未触发')
          : r.reason
            ? r.reason
            : (r.observed && r.observed > 0
              ? `试跑完成：命中 ${r.observed} 个目录（已记入 observe 审计日志，未建任务）。`
              : `巡检完成，本次触发 ${r.triggered} 个规则目录。`),
      );
      load();
    } catch (err) {
      setMsg(err instanceof Error ? err.message : '触发失败');
    }
  };

  const handlePromote = async (deskId: string, subdir: string) => {
    try {
      await pegasApi.promoteDesk(deskId, subdir);
      onPromoted?.();
    } catch (err) {
      setMsg(err instanceof Error ? err.message : '升格失败');
    }
  };

  return (
    <div className="p-6 max-w-4xl mx-auto space-y-6">
      <div>
        <h1 className="text-lg font-bold">书桌（Desk）自动化巡检</h1>
        <p className="text-xs text-slate-500 mt-1">
          在绑定目录或一级子目录放入只读 <code className="px-1 py-0.5 rounded bg-slate-100 dark:bg-slate-800">DESK.md</code>，变更时自动按 Role Profile 执行，产物落盘至 <code className="px-1 py-0.5 rounded bg-slate-100 dark:bg-slate-800">_out/</code>，无变化 0 Token 短路跳过。
        </p>
      </div>

      <form onSubmit={handleCreate} className="p-4 rounded-2xl bg-white dark:bg-slate-900 border border-slate-200/80 dark:border-slate-800 grid grid-cols-1 md:grid-cols-2 gap-3 text-xs">
        <input value={name} onChange={(e) => setName(e.target.value)} placeholder="书桌名称（如：论文整理书桌）" className="px-3 py-2 rounded-xl border border-slate-200 dark:border-slate-700 bg-transparent" />
        <input value={dirPath} onChange={(e) => setDirPath(e.target.value)} placeholder="本地目录绝对路径（如：/Users/ming/Desk）" className="px-3 py-2 rounded-xl border border-slate-200 dark:border-slate-700 bg-transparent" />
        <select value={roleId} onChange={(e) => setRoleId(e.target.value)} className="px-3 py-2 rounded-xl border border-slate-200 dark:border-slate-700 bg-transparent">
          <option value="general">Role: general（通用）</option>
          <option value="coding">Role: coding（软件工程）</option>
          <option value="research">Role: research（调研分析）</option>
          <option value="life_ops">Role: life_ops（个人事务）</option>
        </select>
        <div className="flex gap-2">
          <select value={triggerMode} onChange={(e) => setTriggerMode(e.target.value as 'poll' | 'fs_watch')} className="flex-1 px-3 py-2 rounded-xl border border-slate-200 dark:border-slate-700 bg-transparent">
            <option value="poll">定时轮询 (31m)</option>
            <option value="fs_watch">文件监听 (防抖 4s)</option>
          </select>
          <select value={approvalPolicy} onChange={(e) => setApprovalPolicy(e.target.value as 'deny_on_prompt' | 'ask_human')} className="flex-1 px-3 py-2 rounded-xl border border-slate-200 dark:border-slate-700 bg-transparent">
            <option value="deny_on_prompt">静默拒绝高危</option>
            <option value="ask_human">推送审批卡片</option>
          </select>
          <select value={dispatchMode} onChange={(e) => setDispatchMode(e.target.value as AutomationDispatchMode)} className="flex-1 px-3 py-2 rounded-xl border border-slate-200 dark:border-slate-700 bg-transparent">
            <option value="observe">observe（试跑观察）</option>
            <option value="auto">auto（自动执行）</option>
            <option value="off">off（关闭）</option>
          </select>
        </div>
        <div className="md:col-span-2 flex items-center justify-between">
          <span className="text-[11px] text-indigo-600 dark:text-indigo-400">{msg ?? ''}</span>
          <button type="submit" className="px-4 py-2 rounded-xl bg-slate-900 text-white dark:bg-indigo-500 font-medium">添加书桌</button>
        </div>
      </form>

      <div className="space-y-3">
        {desks.length === 0 && <div className="text-xs text-slate-400 text-center py-8">暂无书桌，添加一个本地目录开始使用。</div>}
        {desks.map((d) => (
          <div key={d.id} className="p-4 rounded-2xl bg-white dark:bg-slate-900 border border-slate-200/80 dark:border-slate-800 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <div className="font-semibold text-sm flex items-center gap-2">
                  <span>{d.name}</span>
                  <span className="px-2 py-0.5 rounded-full text-[10px] bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300">{d.role_id}</span>
                  <span className="px-2 py-0.5 rounded-full text-[10px] bg-indigo-50 dark:bg-indigo-950 text-indigo-600 dark:text-indigo-300">{d.trigger_mode}</span>
                </div>
                <div className="text-[11px] font-mono text-slate-500 mt-0.5">{d.dir_path}</div>
              </div>
              <div className="flex items-center gap-2 text-xs">
                <select
                  value={d.dispatch_mode ?? 'observe'}
                  onChange={(e) => void pegasApi.updateDesk(d.id, { dispatch_mode: e.target.value }).then(load).catch((err) => setMsg(err instanceof Error ? err.message : '更新失败'))}
                  className="px-2 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-transparent text-[11px]"
                >
                  <option value="observe">observe</option>
                  <option value="auto">auto</option>
                  <option value="off">off</option>
                </select>
                <button type="button" onClick={() => void handleTrigger(d.id)} className="px-3 py-1.5 rounded-lg bg-indigo-50 text-indigo-700 dark:bg-indigo-950 dark:text-indigo-300 hover:bg-indigo-100">立即巡检</button>
                <button type="button" onClick={() => void pegasApi.updateDesk(d.id, { enabled: d.enabled !== 1 }).then(load).catch((err) => setMsg(err instanceof Error ? err.message : '切换失败'))} className="px-3 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700">{d.enabled === 1 ? '已启用' : '已暂停'}</button>
                <button type="button" onClick={() => void pegasApi.deleteDesk(d.id).then(load).catch((err) => setMsg(err instanceof Error ? err.message : '删除失败'))} className="px-2.5 py-1.5 rounded-lg text-rose-600 hover:bg-rose-50 dark:hover:bg-rose-950">删除</button>
              </div>
            </div>

            {d.snapshots && d.snapshots.length > 0 && (
              <div className="space-y-1.5 pt-2 border-t border-slate-100 dark:border-slate-800">
                {d.snapshots.map((sn) => (
                  <div key={sn.subdir} className="flex items-center justify-between gap-2 text-xs px-3 py-2 rounded-xl bg-slate-50 dark:bg-slate-800/60">
                    <div className="min-w-0">
                      <span className="font-mono font-semibold mr-2">{sn.subdir}</span>
                      <span className="px-1.5 py-0.5 rounded text-[10px] bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 mr-2">{sn.status}{sn.progress ? ` (${sn.progress})` : ''}</span>
                      <span className="text-slate-500 truncate">{sn.last_note ?? '暂无摘要'}</span>
                    </div>
                    <button type="button" onClick={() => void handlePromote(d.id, sn.subdir)} className="shrink-0 text-[11px] text-indigo-600 dark:text-indigo-400 hover:underline">转入对话 →</button>
                  </div>
                ))}
              </div>
            )}
          </div>
        ))}
      </div>

      {observeLogs.length > 0 && (
        <div className="p-4 rounded-2xl bg-white dark:bg-slate-900 border border-slate-200/80 dark:border-slate-800 space-y-2 text-xs">
          <div className="font-semibold text-sm">Observe 试跑审计日志（最近 {observeLogs.length} 条）</div>
          <div className="space-y-1.5">
            {observeLogs.slice(0, 10).map((log) => (
              <div key={log.id} className="flex items-center justify-between gap-2 px-3 py-1.5 rounded-lg bg-amber-50/60 dark:bg-amber-950/30 text-[11px]">
                <span className="truncate"><span className="font-mono font-semibold text-amber-700 dark:text-amber-300 mr-2">[{log.decision}]</span>{log.summary}</span>
                <span className="text-slate-400 font-mono shrink-0">{log.createdAt.slice(11, 19)}</span>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
};
