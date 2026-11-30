import React, { useCallback, useEffect, useState } from 'react';
import { RefreshCw, Plus, Trash2, ArrowUpRight } from 'lucide-react';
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
  const [showCreate, setShowCreate] = useState(false);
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
      setShowCreate(false);
      setMsg(dispatchMode === 'observe' ? '书桌已创建（observe 试跑模式，确认命中后再切至自动）。' : '书桌已创建并激活。');
      load();
    } catch (err) {
      setMsg(err instanceof Error ? err.message : '创建失败');
    }
  };

  const handleTrigger = async (id: string) => {
    setMsg('正在巡检书桌目录指纹…');
    try {
      const r = await pegasApi.triggerDesk(id, true);
      setMsg(
        !r.ok
          ? (r.reason ?? '巡检未触发')
          : r.reason
            ? r.reason
            : r.observed && r.observed > 0
              ? `试跑命中 ${r.observed} 个目录（已记入 observe 审计日志）`
              : `巡检完成，本次触发 ${r.triggered} 个规则目录。`,
      );
      load();
    } catch (err) {
      setMsg(err instanceof Error ? err.message : '触发失败');
    }
  };

  return (
    <div className="h-full overflow-y-auto clean-scroll px-4 sm:px-6 py-6">
      <div className="max-w-[880px] mx-auto space-y-5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h1 className="t-heading m-0" style={{ color: 'var(--ink)' }}>书桌与目录自动化</h1>
            <p className="t-sm m-0 mt-0.5" style={{ color: 'var(--ink-3)' }}>
              绑定目录放置只读 DESK.md，无变化 0 Token 短路，产物隔离落盘至 _out/，支持一键升格转入对话。
            </p>
          </div>
          <button
            type="button"
            onClick={() => setShowCreate((v) => !v)}
            className="px-4 py-2 btn-ink t-sm font-medium inline-flex items-center gap-1.5 shrink-0"
          >
            <Plus size={14} strokeWidth={1.8} />
            <span>新建书桌</span>
          </button>
        </div>

        {msg && (
          <div className="studio-well px-4 py-2.5 t-sm" style={{ color: 'var(--brand)' }}>{msg}</div>
        )}

        {showCreate && (
          <form onSubmit={(e) => void handleCreate(e)} className="studio-card p-5 grid grid-cols-1 md:grid-cols-2 gap-3">
            <input value={name} onChange={(e) => setName(e.target.value)} placeholder="书桌名称（如：论文整理书桌）" className="px-3.5 py-2 rounded-full t-sm focus:outline-none" style={{ background: 'var(--bg-soft)', color: 'var(--ink)' }} />
            <input value={dirPath} onChange={(e) => setDirPath(e.target.value)} placeholder="本地绝对路径（如：/Users/ming/Desk）" className="px-3.5 py-2 rounded-full t-sm t-mono focus:outline-none" style={{ background: 'var(--bg-soft)', color: 'var(--ink)' }} />
            <select value={roleId} onChange={(e) => setRoleId(e.target.value)} className="px-3.5 py-2 rounded-full t-sm focus:outline-none" style={{ background: 'var(--bg-soft)', color: 'var(--ink)' }}>
              <option value="general">Role: general（通用）</option>
              <option value="coding">Role: coding（软件工程）</option>
              <option value="research">Role: research（调研分析）</option>
              <option value="life_ops">Role: life_ops（个人事务）</option>
            </select>
            <div className="flex gap-2">
              <select value={triggerMode} onChange={(e) => setTriggerMode(e.target.value as 'poll' | 'fs_watch')} className="flex-1 px-3 py-2 rounded-full t-sm focus:outline-none" style={{ background: 'var(--bg-soft)', color: 'var(--ink)' }}>
                <option value="poll">定时轮询 (31m)</option>
                <option value="fs_watch">文件监听 (4s)</option>
              </select>
              <select value={approvalPolicy} onChange={(e) => setApprovalPolicy(e.target.value as 'deny_on_prompt' | 'ask_human')} className="flex-1 px-3 py-2 rounded-full t-sm focus:outline-none" style={{ background: 'var(--bg-soft)', color: 'var(--ink)' }}>
                <option value="deny_on_prompt">静默拒高危</option>
                <option value="ask_human">推审批卡</option>
              </select>
            </div>
            <div className="md:col-span-2 flex flex-wrap items-center justify-between gap-2 pt-1">
              <div className="inline-flex rounded-full p-0.5" style={{ background: 'var(--bg-soft)' }}>
                {([['off', '关闭'], ['observe', '试跑'], ['auto', '自动']] as const).map(([m, lbl]) => (
                  <button
                    key={m}
                    type="button"
                    onClick={() => setDispatchMode(m)}
                    className="px-3 py-1 rounded-full t-sm tr-fast"
                    style={dispatchMode === m ? { background: 'var(--bg-surface)', color: 'var(--ink)', fontWeight: 500, boxShadow: 'var(--shadow-btn-secondary)' } : { color: 'var(--ink-2)' }}
                  >
                    {lbl}
                  </button>
                ))}
              </div>
              <button type="submit" className="px-4 py-2 btn-ink t-sm font-medium">保存书桌</button>
            </div>
          </form>
        )}

        <div className="space-y-3.5">
          {desks.length === 0 && (
            <div className="studio-card py-14 text-center t-sm" style={{ color: 'var(--ink-3)' }}>
              暂无书桌规则，点击右上角「新建书桌」绑定一个本地目录即可开始。
            </div>
          )}
          {desks.map((d) => (
            <article key={d.id} className="studio-card p-5 space-y-3.5">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div className="min-w-0 space-y-0.5">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="t-body font-semibold" style={{ color: 'var(--ink)' }}>{d.name}</span>
                    <span className="px-2.5 py-0.5 rounded-full studio-well t-sm t-mono" style={{ color: 'var(--ink-2)' }}>{d.role_id}</span>
                    <span className="px-2.5 py-0.5 rounded-full studio-well t-sm" style={{ color: 'var(--ink-3)' }}>{d.trigger_mode}</span>
                  </div>
                  <div className="t-sm t-mono truncate" style={{ color: 'var(--ink-3)' }}>{d.dir_path}</div>
                </div>

                {/* Segmented off / observe / auto toggle */}
                <div className="flex flex-wrap items-center gap-2 shrink-0">
                  <div className="inline-flex rounded-full p-0.5" style={{ background: 'var(--bg-soft)' }}>
                    {([['off', '关闭'], ['observe', '试跑'], ['auto', '自动']] as const).map(([m, lbl]) => {
                      const active = (d.dispatch_mode ?? 'observe') === m;
                      return (
                        <button
                          key={m}
                          type="button"
                          onClick={() => void pegasApi.updateDesk(d.id, { dispatch_mode: m }).then(load)}
                          className="px-3 py-1 rounded-full t-sm tr-fast"
                          style={active ? { background: 'var(--bg-surface)', color: 'var(--ink)', fontWeight: 500, boxShadow: 'var(--shadow-btn-secondary)' } : { color: 'var(--ink-2)' }}
                        >
                          {lbl}
                        </button>
                      );
                    })}
                  </div>
                  <button type="button" onClick={() => void handleTrigger(d.id)} className="px-3 py-1.5 btn-sec t-sm inline-flex items-center gap-1">
                    <RefreshCw size={13} strokeWidth={1.6} />
                    <span>立即巡检</span>
                  </button>
                  <button type="button" aria-label={`删除书桌 ${d.name}`} onClick={() => void pegasApi.deleteDesk(d.id).then(load)} className="p-1.5 rounded-full hover-soft" style={{ color: 'var(--danger)' }}>
                    <Trash2 size={15} strokeWidth={1.6} />
                  </button>
                </div>
              </div>

              {d.snapshots && d.snapshots.length > 0 && (
                <div className="space-y-2 pt-2 border-t" style={{ borderColor: 'var(--border)' }}>
                  {d.snapshots.map((sn) => (
                    <div key={sn.subdir} className="studio-well px-3.5 py-2.5 flex flex-wrap items-center justify-between gap-2 t-sm">
                      <div className="min-w-0 flex items-center gap-2">
                        <span className="t-mono font-semibold" style={{ color: 'var(--ink)' }}>{sn.subdir}</span>
                        <span className="px-2 py-0.5 rounded-full" style={{ background: 'var(--bg-surface)', color: 'var(--ink-2)' }}>{sn.status}</span>
                        <span className="truncate" style={{ color: 'var(--ink-3)' }}>{sn.last_note ?? '暂无摘要'}</span>
                      </div>
                      <button
                        type="button"
                        onClick={() => void pegasApi.promoteDesk(d.id, sn.subdir).then(() => onPromoted?.())}
                        className="inline-flex items-center gap-1 font-medium hover:underline shrink-0"
                        style={{ color: 'var(--brand)' }}
                      >
                        <span>转入对话</span>
                        <ArrowUpRight size={14} strokeWidth={1.6} />
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </article>
          ))}
        </div>

        {observeLogs.length > 0 && (
          <section className="studio-card p-5 space-y-2.5">
            <div className="t-body font-semibold" style={{ color: 'var(--ink)' }}>Observe 试跑审计日志（{observeLogs.length}）</div>
            <div className="space-y-1.5">
              {observeLogs.slice(0, 8).map((log) => (
                <div key={log.id} className="studio-well px-3.5 py-2 flex items-center justify-between gap-2 t-sm">
                  <span className="truncate" style={{ color: 'var(--ink-2)' }}>
                    <span className="t-mono font-semibold mr-2" style={{ color: 'var(--warn)' }}>[{log.decision}]</span>
                    {log.summary}
                  </span>
                  <span className="t-mono shrink-0" style={{ color: 'var(--ink-3)' }}>{log.createdAt.slice(11, 19)}</span>
                </div>
              ))}
            </div>
          </section>
        )}
      </div>
    </div>
  );
};
