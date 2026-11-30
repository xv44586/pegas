import React, { useEffect, useState } from 'react';
import type { Task } from '@pegas/contracts';
import { pegasApi, type TaskDetailPayload } from '../api/client.js';
import { ContextInspector } from './ContextInspector.js';
import { ArtifactCard, type ArtifactCardData } from './tool-trace/ArtifactCard.js';
import { RunToolTrace, type ToolCallItem } from './tool-trace/RunToolTrace.js';

export interface TaskDrawerProps {
  task: Task | null;
  tools: ToolCallItem[];
  liveDelta: string;
  artifacts: ArtifactCardData[];
  onClose: () => void;
}

export const TaskDrawer: React.FC<TaskDrawerProps> = ({ task, tools, liveDelta, artifacts, onClose }) => {
  const [tab, setTab] = useState<'chat' | 'delivery' | 'context' | 'audit'>('chat');
  const [detail, setDetail] = useState<TaskDetailPayload | null>(null);
  const [steerText, setSteerText] = useState('');
  const [actionMsg, setActionMsg] = useState('');

  const loadDetail = (id: string) => {
    pegasApi.getTaskDetail(id).then(setDetail).catch(() => setDetail(null));
  };

  useEffect(() => {
    if (task) {
      setActionMsg('');
      loadDetail(task.id);
    }
  }, [task?.id, task?.status]);

  if (!task) return null;

  const dbArtifacts: ArtifactCardData[] = (detail?.artifacts ?? []).map((a) => ({
    id: a.id,
    kind: a.kind as ArtifactCardData['kind'],
    title: a.title,
    path: a.filePath,
  }));
  const allArtifacts = artifacts.length > 0 ? artifacts : dbArtifacts;

  const handleSteer = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!steerText.trim()) return;
    await pegasApi.steerTask(task.id, steerText.trim());
    setSteerText('');
    setActionMsg('已发送纠偏插话指令');
    loadDetail(task.id);
  };

  const handleAction = async (kind: 'cancel' | 'reopen' | 'merge') => {
    if (kind === 'cancel') await pegasApi.cancelTask(task.id);
    if (kind === 'reopen') await pegasApi.reopenTask(task.id);
    if (kind === 'merge') await pegasApi.mergeTask(task.id);
    setActionMsg(kind === 'cancel' ? '已中止当前任务' : kind === 'reopen' ? '已启动新一轮 Run' : '已标记合并');
    loadDetail(task.id);
  };

  return (
    <aside className="fixed inset-y-0 right-0 z-40 w-full max-w-xl bg-white dark:bg-slate-900 border-l border-slate-200 dark:border-slate-800 shadow-2xl flex flex-col">
      <div className="px-4 py-3 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between gap-2">
        <div className="min-w-0">
          <div className="text-sm font-semibold truncate">{task.title}</div>
          <div className="text-[11px] text-slate-500 font-mono">{task.id} · {detail?.task.status ?? task.status} · {task.executorId}</div>
        </div>
        <div className="flex items-center gap-1.5 shrink-0">
          {(detail?.task.status ?? task.status) === 'running' ? (
            <button type="button" onClick={() => void handleAction('cancel')} className="px-2 py-1 rounded-lg text-[11px] bg-rose-50 text-rose-600 dark:bg-rose-950 dark:text-rose-300">中止</button>
          ) : (
            <>
              <button type="button" onClick={() => void handleAction('reopen')} className="px-2 py-1 rounded-lg text-[11px] bg-indigo-50 text-indigo-700 dark:bg-indigo-950 dark:text-indigo-300">重开 Run</button>
              {(detail?.task.status ?? task.status) === 'failed' && task.executorId !== 'builtin' && (
                <button type="button" onClick={() => void pegasApi.reopenTask(task.id, undefined, 'builtin').then(() => { setActionMsg('已改用内置兜底重跑'); loadDetail(task.id); })} className="px-2 py-1 rounded-lg text-[11px] border border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800">改用内置兜底重跑</button>
              )}
            </>
          )}
          {!(detail?.task.mergedAt ?? task.mergedAt) && (detail?.task.status ?? task.status) === 'completed' && (
            <button type="button" onClick={() => void handleAction('merge')} className="px-2 py-1 rounded-lg text-[11px] bg-emerald-600 text-white">批准合并</button>
          )}
          <button type="button" onClick={onClose} className="px-2.5 py-1 rounded-lg text-xs border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800">
            关闭
          </button>
        </div>
      </div>

      <div className="px-4 pt-2 border-b border-slate-200 dark:border-slate-800 flex gap-2 text-xs">
        {([
          ['chat', '单事上下文'],
          ['delivery', `交付与产物 (${allArtifacts.length})`],
          ['context', `Context 快照 (${detail?.contextSnapshot?.tokenBreakdown?.total ?? 0} tok)`],
          ['audit', `只读审计 (${detail?.audit.length ?? tools.length})`],
        ] as const).map(([id, label]) => (
          <button
            key={id}
            type="button"
            onClick={() => setTab(id)}
            className={`pb-2 px-1 border-b-2 font-medium transition ${tab === id ? 'border-indigo-600 text-indigo-600 dark:text-indigo-400' : 'border-transparent text-slate-500'}`}
          >
            {label}
          </button>
        ))}
      </div>

      <div className="flex-1 overflow-y-auto p-4 space-y-4 text-xs">
        {actionMsg && <div className="px-3 py-1.5 rounded-lg bg-emerald-50 dark:bg-emerald-950/50 text-emerald-700 dark:text-emerald-300">{actionMsg}</div>}

        {tab === 'chat' && (
          <>
            <div className="p-3 rounded-xl bg-slate-50 dark:bg-slate-800/60 space-y-1">
              <div className="text-[10px] font-semibold text-slate-400">任务目标</div>
              <div className="text-slate-700 dark:text-slate-200 leading-relaxed">{task.clarifiedGoal ?? task.intent}</div>
            </div>
            {tools.length > 0 ? (
              <div className="rounded-2xl border border-indigo-200 dark:border-indigo-800/80 bg-indigo-50/30 dark:bg-indigo-950/20 p-3 space-y-2.5">
                <div className="font-semibold text-indigo-700 dark:text-indigo-300">Run 工具调用轨迹 · {tools.length} 次调用</div>
                <RunToolTrace tools={tools} runStatus={task.status} runError={detail?.runs[0]?.errorMessage ?? null} />
              </div>
            ) : (
              <div className="p-4 rounded-xl border border-dashed border-slate-200 dark:border-slate-800 text-slate-400 text-center">
                暂无实时工具调用事件，执行启动后将通过 SSE 自动推送。
              </div>
            )}
            {detail?.runs[0]?.errorMessage && (
              <div className="rounded-xl overflow-hidden border border-rose-300 dark:border-rose-800 bg-slate-950 text-rose-300 font-mono text-[11px]">
                <div className="px-3 py-1.5 bg-rose-950/60 border-b border-rose-900 flex items-center justify-between text-[10px]">
                  <span>最近一次 Run 失败日志 ({detail.runs[0].id})</span>
                  <span>{detail.runs[0].executorId}</span>
                </div>
                <pre className="p-3 whitespace-pre-wrap break-all">{detail.runs[0].errorMessage}</pre>
              </div>
            )}
            {liveDelta && (
              <div className="p-3 rounded-xl bg-white dark:bg-slate-950 border border-slate-200 dark:border-slate-800 font-mono text-[11px] whitespace-pre-wrap">
                {liveDelta}
              </div>
            )}
          </>
        )}

        {tab === 'delivery' && (
          <div className="space-y-3">
            {allArtifacts.length > 0 ? (
              allArtifacts.map((art) => <ArtifactCard key={art.id} artifact={art} />)
            ) : (
              <div className="py-8 text-center text-slate-400">任务交付后将在此展示截图、Diff、测试报告与文件产物。</div>
            )}
          </div>
        )}

        {tab === 'context' && (
          <div className="space-y-3 text-xs">
            <ContextInspector snapshot={detail?.contextSnapshot} audit={detail?.audit ?? []} />
            <div className="space-y-2 font-mono text-[11px]">
            {(detail?.runs ?? []).map((r) => (
              <div key={r.id} className="p-2.5 rounded-xl bg-slate-50 dark:bg-slate-800/50 space-y-1">
                <div className="flex justify-between"><span>{r.id}</span><span>{r.status}</span></div>
                {r.summary && <div className="text-slate-500 font-sans">{r.summary}</div>}
                {r.errorMessage && <div className="text-rose-500">{r.errorMessage}</div>}
              </div>
            ))}
            {(detail?.runs ?? []).length === 0 && <div className="text-slate-400 font-sans">暂无 Run 记录</div>}
            </div>
          </div>
        )}

        {tab === 'audit' && (
          <div className="space-y-1.5 font-mono text-[11px]">
            {(detail?.audit ?? []).map((a) => (
              <div key={a.id} className="p-2 rounded-lg bg-slate-50 dark:bg-slate-800/50 flex items-center justify-between gap-2">
                <span className="truncate">[{a.entryType}] {a.summary}</span>
                <span className="text-slate-400 shrink-0">{a.createdAt.slice(11, 19)}</span>
              </div>
            ))}
            {(detail?.audit ?? []).length === 0 && <div className="text-slate-400 font-sans">暂无审计记录</div>}
          </div>
        )}
      </div>

      <form onSubmit={(e) => void handleSteer(e)} className="p-3 border-t border-slate-200 dark:border-slate-800 flex gap-2">
        <input
          value={steerText}
          onChange={(e) => setSteerText(e.target.value)}
          placeholder="向当前任务发送纠偏插话指令 (steer)..."
          className="flex-1 rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 px-3 py-2 text-xs"
        />
        <button type="submit" disabled={!steerText.trim()} className="px-3.5 py-2 rounded-xl bg-slate-900 dark:bg-indigo-500 text-white text-xs font-medium disabled:opacity-50">
          插话
        </button>
      </form>
    </aside>
  );
};
