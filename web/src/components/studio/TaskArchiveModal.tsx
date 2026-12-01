import React, { useEffect, useMemo, useState } from 'react';
import { X, RefreshCw, Send, CheckCircle2, RotateCcw, OctagonX, Activity } from 'lucide-react';
import type { Project, RunFeedback, Task, TaskLivenessSnapshot } from '@pegas/contracts';
import { pegasApi, type TaskDetailPayload } from '../../api/client.js';
import { ContextInspector } from '../ContextInspector.js';
import { MarkdownView } from '../MarkdownView.js';
import { ArtifactCard, type ArtifactCardData } from '../tool-trace/ArtifactCard.js';
import type { ToolCallItem } from '../tool-trace/RunToolTrace.js';
import { SingleTaskCausalMap } from './SingleTaskCausalMap.js';
import { formatElapsed, healthMeta, TaskStatusDot, taskStatusLabel } from './DotMatrixLoader.js';
import { RunFeedbackBar } from './RunFeedbackBar.js';
import { RunLineageList } from './RunLineageList.js';
import { StudioDialog } from './StudioDialog.js';
import { ToolCallAccordion } from './ToolCallAccordion.js';
import { VisualEvidence, type VisualEvidenceItem } from './VisualEvidence.js';

export interface TaskArchiveModalProps {
  task: Task | null;
  projects: Project[];
  tools: ToolCallItem[];
  liveDelta: string;
  liveness?: TaskLivenessSnapshot;
  onClose: () => void;
  onRefresh: () => void;
}

type ArchiveTab = 'history' | 'map' | 'artifacts' | 'audit';

export const TaskArchiveModal: React.FC<TaskArchiveModalProps> = ({
  task,
  projects,
  tools,
  liveDelta,
  liveness,
  onClose,
  onRefresh,
}) => {
  const [tab, setTab] = useState<ArchiveTab>('history');
  const [detail, setDetail] = useState<TaskDetailPayload | null>(null);
  const [feedbacks, setFeedbacks] = useState<RunFeedback[]>([]);
  const [probedSnap, setProbedSnap] = useState<TaskLivenessSnapshot | null>(null);
  const [probing, setProbing] = useState(false);
  const [inputText, setInputText] = useState('');
  const [actionMsg, setActionMsg] = useState('');
  const [tickSec, setTickSec] = useState(0);

  const loadAll = (id: string) => {
    pegasApi.getTaskDetail(id).then(setDetail).catch(() => setDetail(null));
    pegasApi.listTaskFeedback(id).then((r) => setFeedbacks(r.items ?? [])).catch(() => setFeedbacks([]));
  };

  useEffect(() => {
    if (!task) return;
    setTab('history');
    setActionMsg('');
    setProbedSnap(null);
    setTickSec(0);
    loadAll(task.id);
  }, [task?.id, task?.status]);

  useEffect(() => {
    if (!task || task.status !== 'running') return;
    const timer = setInterval(() => setTickSec((s) => s + 1), 1000);
    return () => clearInterval(timer);
  }, [task?.id, task?.status]);

  const activeSnap = probedSnap ?? liveness;
  const activeTask = detail?.task ?? task;
  const projectLabel = useMemo(
    () => projects.find((p) => p.id === activeTask?.projectId)?.name ?? '独立事项',
    [projects, activeTask?.projectId],
  );

  if (!task || !activeTask) return null;

  const latestRunId = detail?.runs[0]?.id ?? activeTask.activeRunId ?? `task:${activeTask.id}`;
  const latestFeedback = feedbacks.find((f) => f.runId === latestRunId) ?? feedbacks[0] ?? null;
  const hMeta = healthMeta(activeSnap?.health);

  const artifacts: ArtifactCardData[] = (detail?.artifacts ?? []).map((a) => ({
    id: a.id,
    kind: a.kind as ArtifactCardData['kind'],
    title: a.title,
    path: a.filePath,
    meta: a.diff?.branch,
    files: a.diff?.files,
    snippet: a.diff?.lines.length ? a.diff.lines.join('\n') : undefined,
  }));

  const visualItems: VisualEvidenceItem[] = (detail?.artifacts ?? [])
    .filter((a) => a.kind === 'diff' || a.kind === 'screenshot' || a.kind === 'video' || a.kind === 'diagram' || a.kind === 'doc_diff')
    .map((a) => {
      if (a.kind === 'diff') {
        const diffMeta = [a.diff?.branch, a.diff?.worktreePath].filter(Boolean).join(' · ');
        const lines = a.diff?.lines.length ? a.diff.lines : [`+ 产物路径: ${a.filePath}`];
        return { id: a.id, kind: 'diff', title: a.title, filePath: diffMeta || a.filePath, lines };
      }
      if (a.kind === 'screenshot') return { id: a.id, kind: 'screenshot', title: a.title, caption: a.filePath };
      if (a.kind === 'video') return { id: a.id, kind: 'video', title: a.title, summary: a.filePath };
      if (a.kind === 'diagram') return { id: a.id, kind: 'diagram', title: a.title };
      return { id: a.id, kind: 'doc_diff', title: a.title, segments: [{ type: 'same', text: `文档变更产物：${a.filePath}` }] };
    });

  const handleProbeNow = async () => {
    setProbing(true);
    try {
      const r = await pegasApi.probeTask(activeTask.id);
      if (r.snapshot) {
        setProbedSnap(r.snapshot);
        setActionMsg(`Watchdog 巡检完成：${healthMeta(r.snapshot.health).label} · ${r.snapshot.lastActivityAgoSec}s 前活跃`);
      } else {
        setActionMsg('当前任务未处于活跃运行状态');
      }
    } finally {
      setProbing(false);
    }
  };

  const handleAction = async (kind: 'cancel' | 'reopen' | 'merge' | 'builtin') => {
    if (kind === 'cancel') await pegasApi.cancelTask(activeTask.id);
    if (kind === 'reopen') await pegasApi.reopenTask(activeTask.id);
    if (kind === 'builtin') await pegasApi.reopenTask(activeTask.id, undefined, 'builtin');
    if (kind === 'merge') await pegasApi.mergeTask(activeTask.id);
    setActionMsg(
      kind === 'cancel' ? '已中止当前任务' : kind === 'merge' ? '已验收并标记合并' : kind === 'builtin' ? '已切换 builtin 兜底重跑' : '已启动新一轮 Run',
    );
    loadAll(activeTask.id);
    onRefresh();
  };

  const handleBottomSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const text = inputText.trim();
    if (!text) return;
    setInputText('');
    if (activeTask.status === 'running') {
      await pegasApi.steerTask(activeTask.id, text);
      setActionMsg('已发送实时纠偏插话 (steer)');
    } else if (!activeTask.mergedAt) {
      await pegasApi.reopenTask(activeTask.id, text);
      setActionMsg('已带要求退回并拉起新一轮 Run');
    } else {
      await pegasApi.sendMessage(`基于 #${activeTask.id}（${activeTask.title}）衍生跟进：${text}`, 'task');
      setActionMsg('已派生继承上下文的新 Task');
    }
    loadAll(activeTask.id);
    onRefresh();
  };

  const bottomPlaceholder =
    activeTask.status === 'running'
      ? '任务进行中：直接输入实时纠偏指令 (steer)...'
      : !activeTask.mergedAt
        ? '输入修改要求并退回返工 (reopen)...'
        : '已合并归档：输入要求将自动派生继承上下文的新 Task...';

  return (
    <StudioDialog open={Boolean(task)} onClose={onClose} ariaLabel={`单事完整档案：${activeTask.title}`} maxWidthClass="w-[min(960px,calc(100vw-24px))]">
      {/* Live Status Header */}
      <header className="px-5 py-4 border-b flex flex-wrap items-center justify-between gap-3 shrink-0" style={{ borderColor: 'var(--border)' }}>
        <div className="min-w-0 flex items-center gap-3 flex-1">
          <TaskStatusDot status={activeTask.status} health={activeSnap?.health} />
          <div className="min-w-0">
            <div className="t-body font-semibold truncate" style={{ color: 'var(--ink)' }}>{activeTask.title}</div>
            <div className="t-sm t-num truncate" style={{ color: 'var(--ink-3)' }}>
              {projectLabel} · {activeTask.executorId} · {taskStatusLabel(activeTask.status)}
              {activeTask.status === 'running' && (
                <> · 已运行 {formatElapsed((activeSnap?.elapsedSec ?? 0) + tickSec)} · <span style={{ color: hMeta.color }}>{hMeta.label}</span></>
              )}
            </div>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2 shrink-0">
          {activeTask.status === 'running' && (
            <>
              <button type="button" disabled={probing} onClick={() => void handleProbeNow()} className="px-3 py-1.5 btn-sec t-sm font-medium inline-flex items-center gap-1.5">
                <RefreshCw size={13} strokeWidth={1.6} className={probing ? 'spin-subtle' : ''} />
                <span>立即巡检</span>
              </button>
              <button type="button" onClick={() => void handleAction('cancel')} className="px-3 py-1.5 btn-sec t-sm font-medium inline-flex items-center gap-1.5" style={{ color: 'var(--danger)' }}>
                <OctagonX size={13} strokeWidth={1.6} />
                <span>中止</span>
              </button>
            </>
          )}
          {activeTask.status === 'completed' && !activeTask.mergedAt && (
            <button type="button" onClick={() => void handleAction('merge')} className="px-3.5 py-1.5 btn-brand t-sm font-medium inline-flex items-center gap-1.5">
              <CheckCircle2 size={14} strokeWidth={1.7} />
              <span>验收并合并</span>
            </button>
          )}
          {activeTask.status !== 'running' && activeTask.status !== 'waiting_continue' && (
            <button type="button" onClick={() => void handleAction('reopen')} className="px-3 py-1.5 btn-sec t-sm font-medium inline-flex items-center gap-1.5">
              <RotateCcw size={13} strokeWidth={1.6} />
              <span>重跑</span>
            </button>
          )}
          {activeTask.status === 'failed' && activeTask.executorId !== 'builtin' && (
            <button type="button" onClick={() => void handleAction('builtin')} className="px-3 py-1.5 btn-sec t-sm font-medium">
              builtin 兜底
            </button>
          )}
          <button type="button" onClick={onClose} aria-label="关闭档案" className="p-1.5 rounded-full hover-soft tr-fast" style={{ color: 'var(--ink-2)' }}>
            <X size={17} strokeWidth={1.6} />
          </button>
        </div>
      </header>

      {/* 4 Views Segmented Tabs */}
      <div className="px-5 py-2.5 border-b flex items-center justify-between gap-3 shrink-0 overflow-x-auto" style={{ borderColor: 'var(--border)', background: 'var(--bg-rail)' }}>
        <div className="inline-flex rounded-full p-0.5" style={{ background: 'var(--bg-soft)' }}>
          {([
            ['history', '完整历程'],
            ['map', '单事图谱'],
            ['artifacts', `产物与变更 (${artifacts.length})`],
            ['audit', `技术审计 (${detail?.runs.length ?? 0} Run)`],
          ] as const).map(([id, label]) => (
            <button
              key={id}
              type="button"
              onClick={() => setTab(id)}
              className="px-3.5 py-1 rounded-full t-sm whitespace-nowrap tr-fast"
              style={
                tab === id
                  ? { background: 'var(--bg-surface)', color: 'var(--ink)', fontWeight: 500, boxShadow: 'var(--shadow-btn-secondary)' }
                  : { color: 'var(--ink-2)' }
              }
            >
              {label}
            </button>
          ))}
        </div>
        {actionMsg && <span className="t-sm shrink-0" style={{ color: 'var(--ok)' }}>{actionMsg}</span>}
      </div>

      {/* Main Scrollable Content */}
      <div className="flex-1 overflow-y-auto clean-scroll p-5 space-y-5">
        {tab === 'history' && (
          <>
            <div className="studio-well p-4 space-y-1">
              <div className="t-sm font-medium" style={{ color: 'var(--ink-3)' }}>原始委托目标</div>
              <div className="t-body" style={{ color: 'var(--ink)' }}>{activeTask.clarifiedGoal || activeTask.intent}</div>
            </div>

            {(detail?.runs ?? []).length > 0 && (
              <RunLineageList
                task={activeTask}
                runs={detail?.runs ?? []}
                feedbacks={feedbacks}
                onSavedFeedback={(fb) => setFeedbacks((prev) => [fb, ...prev.filter((x) => x.runId !== fb.runId)])}
              />
            )}

            {/* Chronological Single-Task Events */}
            {(detail?.events ?? []).length > 0 && (
              <div className="rounded-[16px] border divide-y overflow-hidden" style={{ borderColor: 'var(--border)' }}>
                {(detail?.events ?? []).map((ev) => (
                  <div key={ev.id} className="px-4 py-3 flex items-start gap-3">
                    <span className="t-sm t-num shrink-0 w-12" style={{ color: 'var(--ink-3)' }}>{ev.createdAt.slice(11, 16)}</span>
                    <div className="min-w-0 flex-1 space-y-1">
                      <div className="t-sm font-semibold" style={{ color: ev.kind === 'user_message' ? 'var(--brand)' : ev.kind === 'delivery_card' ? 'var(--ok)' : 'var(--ink-2)' }}>
                        {ev.kind === 'user_message' ? '你的委托 / 纠偏' : ev.kind === 'delivery_card' ? '交付结论' : ev.kind}
                      </div>
                      <MarkdownView text={ev.content} />
                    </div>
                  </div>
                ))}
              </div>
            )}

            {/* Watchdog Live Probe & Output Stream */}
            {(activeSnap || liveDelta) && (
              <div className="space-y-2">
                <div className="flex items-center justify-between t-sm">
                  <span className="font-semibold inline-flex items-center gap-1.5" style={{ color: 'var(--ink-2)' }}>
                    <Activity size={14} strokeWidth={1.6} style={{ color: hMeta.color }} />
                    Watchdog 实时探针与输出尾流
                  </span>
                  {activeSnap && (
                    <span className="t-num" style={{ color: hMeta.color }}>
                      {activeSnap.processAlive ? '进程存活' : '槽位已释放'} · 最近巡检 {activeSnap.lastCheckedAt.slice(11, 19)}
                    </span>
                  )}
                </div>
                <pre className="p-3.5 rounded-[12px] t-mono t-sm overflow-x-auto whitespace-pre-wrap max-h-44 overflow-y-auto" style={{ background: 'var(--code-bg)', color: 'var(--code-fg)' }}>
                  {liveDelta || activeSnap?.tailPreview || activeSnap?.currentPhase || '等待实时输出…'}
                </pre>
              </div>
            )}

            <div className="space-y-2">
              <div className="t-sm font-semibold" style={{ color: 'var(--ink-2)' }}>结构化工具调用（点击展开 Input / Output）</div>
              <ToolCallAccordion tools={tools} />
            </div>

            <div className="pt-2 border-t flex flex-wrap items-center justify-between gap-2" style={{ borderColor: 'var(--border)' }}>
              <span className="t-sm" style={{ color: 'var(--ink-3)' }}>此次 Run 人工评测（沉淀至简报复盘）</span>
              <RunFeedbackBar
                runId={latestRunId}
                taskId={activeTask.id}
                initialFeedback={latestFeedback}
                onSaved={(fb) => setFeedbacks((prev) => [fb, ...prev.filter((x) => x.runId !== fb.runId)])}
              />
            </div>
          </>
        )}

        {tab === 'map' && (
          <SingleTaskCausalMap
            task={activeTask}
            detail={detail}
            tools={tools}
            liveness={activeSnap}
            onJumpTab={(next) => setTab(next)}
          />
        )}

        {tab === 'artifacts' && (
          <div className="space-y-4">
            {visualItems.map((v) => (
              <VisualEvidence key={v.id} item={v} />
            ))}
            {artifacts.length > 0 ? (
              <div className="space-y-3">
                {artifacts.map((art) => <ArtifactCard key={art.id} artifact={art} />)}
              </div>
            ) : (
              <div className="studio-well py-10 text-center t-sm" style={{ color: 'var(--ink-3)' }}>
                暂无已落盘产物；交付后将在此全宽展示代码 Diff、UI 对比图、流程图、录屏与文档修订。
              </div>
            )}
          </div>
        )}

        {tab === 'audit' && (
          <div className="space-y-4">
            <ContextInspector snapshot={detail?.contextSnapshot} audit={detail?.audit ?? []} />
            <div className="space-y-2">
              <div className="t-sm font-semibold" style={{ color: 'var(--ink-2)' }}>多轮 Run 历史（{detail?.runs.length ?? 0}）</div>
              {(detail?.runs ?? []).map((r) => (
                <div key={r.id} className="studio-well p-3.5 space-y-1 t-sm">
                  <div className="flex items-center justify-between gap-2 t-mono">
                    <span style={{ color: 'var(--ink)' }}>{r.id} · {r.executorId}</span>
                    <span style={{ color: r.status === 'failed' ? 'var(--danger)' : 'var(--ok)' }}>{r.status}</span>
                  </div>
                  {r.summary && <div style={{ color: 'var(--ink-2)' }}>{r.summary}</div>}
                  {r.errorMessage && <div className="t-mono" style={{ color: 'var(--danger)' }}>{r.errorMessage}</div>}
                </div>
              ))}
            </div>
            <div className="space-y-2">
              <div className="t-sm font-semibold" style={{ color: 'var(--ink-2)' }}>审计日志（{detail?.audit.length ?? 0}）</div>
              {(detail?.audit ?? []).map((a) => (
                <div key={a.id} className="studio-well px-3.5 py-2 flex items-center justify-between gap-2 t-sm t-mono">
                  <span className="truncate" style={{ color: 'var(--ink-2)' }}>[{a.entryType}] {a.summary}</span>
                  <span className="shrink-0" style={{ color: 'var(--ink-3)' }}>{a.createdAt.slice(11, 19)}</span>
                </div>
              ))}
            </div>
          </div>
        )}
      </div>

      {/* Bottom Single-Task Dedicated Input */}
      <form onSubmit={(e) => void handleBottomSubmit(e)} className="px-5 py-3.5 border-t flex items-center gap-2.5 shrink-0" style={{ borderColor: 'var(--border)', background: 'var(--bg-rail)' }}>
        <input
          value={inputText}
          onChange={(e) => setInputText(e.target.value)}
          placeholder={bottomPlaceholder}
          className="flex-1 min-w-0 px-4 py-2 rounded-full t-sm focus:outline-none"
          style={{ background: 'var(--bg-surface)', color: 'var(--ink)', boxShadow: 'var(--shadow-btn-secondary)' }}
        />
        <button type="submit" disabled={!inputText.trim()} className="px-4 py-2 btn-ink t-sm font-medium inline-flex items-center gap-1.5 disabled:opacity-40 shrink-0">
          <Send size={14} strokeWidth={1.7} />
          <span>{activeTask.status === 'running' ? '发送纠偏' : !activeTask.mergedAt ? '要求返工' : '衍生跟进'}</span>
        </button>
      </form>
    </StudioDialog>
  );
};
