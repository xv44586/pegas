import React, { useEffect, useMemo, useState } from 'react';
import { X, RefreshCw, Send, CheckCircle2, RotateCcw, OctagonX, Maximize2 } from 'lucide-react';
import type { Project, RunFeedback, Task, TaskLivenessSnapshot } from '@pegas/contracts';
import { pegasApi, type TaskArtifactPayload, type TaskDetailPayload } from '../../api/client.js';
import { ArchiveAuditView } from './ArchiveAuditView.js';
import { ArtifactCard, type ArtifactCardData } from '../tool-trace/ArtifactCard.js';
import type { ToolCallItem } from '../tool-trace/RunToolTrace.js';
import type { ActivityEntry } from './run-activity-grouping.js';
import { cleanTaskTitle } from './conversation-feed.js';
import { SingleTaskCausalMap } from './SingleTaskCausalMap.js';
import { formatElapsed, healthMeta, TaskStatusDot, taskStatusLabel } from './DotMatrixLoader.js';
import { ArchiveHistoryView } from './ArchiveHistoryView.js';
import { ProjectArtifactRegistration } from './ProjectArtifactRegistration.js';
import { VisualEvidence, type VisualEvidenceItem } from './VisualEvidence.js';

export interface TaskDetailWorkspaceProps {
  task: Task;
  projects: Project[];
  tools: ToolCallItem[];
  activity?: ActivityEntry[];
  liveDelta: string;
  liveness?: TaskLivenessSnapshot;
  compact?: boolean;
  showComposer?: boolean;
  onClose: () => void;
  onExpandModal?: () => void;
  onRefresh: () => void;
}

type ArchiveTab = 'history' | 'map' | 'artifacts' | 'audit';

export const TaskDetailWorkspace: React.FC<TaskDetailWorkspaceProps> = ({
  task,
  projects,
  tools,
  activity = [],
  liveDelta,
  liveness,
  compact = false,
  showComposer = true,
  onClose,
  onExpandModal,
  onRefresh,
}) => {
  const [tab, setTab] = useState<ArchiveTab>('history');
  const [detail, setDetail] = useState<TaskDetailPayload | null>(null);
  const [feedbacks, setFeedbacks] = useState<RunFeedback[]>([]);
  const [probedSnap, setProbedSnap] = useState<TaskLivenessSnapshot | null>(null);
  const [probing, setProbing] = useState(false);
  const [inputText, setInputText] = useState('');
  const [runningMode, setRunningMode] = useState<'append' | 'steer' | 'supersede'>('append');
  const [actionMsg, setActionMsg] = useState('');
  const [tickSec, setTickSec] = useState(0);

  const loadAll = (id: string) => {
    pegasApi.getTaskDetail(id).then(setDetail).catch(() => setDetail(null));
    pegasApi.listTaskFeedback(id).then((r) => setFeedbacks(r.items ?? [])).catch(() => setFeedbacks([]));
  };

  useEffect(() => {
    setTab('history');
    setActionMsg('');
    setProbedSnap(null);
    setTickSec(0);
  }, [task.id]);

  useEffect(() => {
    let cancelled = false;
    pegasApi.getTaskDetail(task.id).then((d) => {
      if (!cancelled) setDetail(d);
    }).catch(() => {
      if (!cancelled) setDetail(null);
    });
    pegasApi.listTaskFeedback(task.id).then((r) => {
      if (!cancelled) setFeedbacks(r.items ?? []);
    }).catch(() => {
      if (!cancelled) setFeedbacks([]);
    });
    return () => {
      cancelled = true;
    };
  }, [task.id, task.status, task.activeRunId]);

  useEffect(() => {
    if (task.status !== 'running') return;
    const timer = setInterval(() => setTickSec((s) => s + 1), 1000);
    return () => clearInterval(timer);
  }, [task.id, task.status]);

  const activeSnap = probedSnap ?? liveness;
  const displayedDetail = detail?.task.id === task.id ? detail : null;
  const activeTask = displayedDetail?.task ?? task;
  const acceptanceRunId = displayedDetail?.acceptanceRunId;
  const canAccept = Boolean(displayedDetail && !activeTask.mergedAt && activeTask.status === 'completed'
    && (acceptanceRunId === undefined || (acceptanceRunId && acceptanceRunId === activeTask.activeRunId)));
  const displayTitle = cleanTaskTitle(activeTask.title);
  const projectLabel = useMemo(
    () => projects.find((p) => p.id === activeTask.projectId)?.name ?? '独立事项',
    [projects, activeTask.projectId],
  );
  const hMeta = healthMeta(activeSnap?.health);

  const registeredArtifacts = displayedDetail?.artifacts ?? [];
  const artifacts: ArtifactCardData[] = registeredArtifacts.map((a) => ({
    id: a.id,
    kind: a.kind as ArtifactCardData['kind'],
    title: a.title,
    path: a.filePath,
    project: a.project,
    createdAt: a.createdAt,
    meta: a.diff?.branch,
    files: a.diff?.files,
    snippet: a.diff?.lines.length ? a.diff.lines.join('\n') : undefined,
  }));

  const onProjectRegistered = (artifact: TaskArtifactPayload) => {
    setDetail((prev) => prev?.task.id === task.id
      ? { ...prev, artifacts: [artifact, ...prev.artifacts.filter((item) => item.id !== artifact.id)] }
      : prev);
  };

  const visualItems: VisualEvidenceItem[] = registeredArtifacts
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

  const handleAction = async (kind: 'cancel' | 'reopen' | 'accept' | 'builtin') => {
    if (probing) return;
    setProbing(true);
    try {
      if (kind === 'cancel') await pegasApi.cancelTask(activeTask.id);
      else if (kind === 'accept') {
        if (!canAccept) return;
        await pegasApi.acceptTaskDelivery(activeTask.id, acceptanceRunId ?? undefined);
      } else await pegasApi.reopenTask(activeTask.id, undefined, kind === 'builtin' ? 'builtin' : undefined, activeTask.status === 'failed' ? (activeTask.activeRunId ?? '') : undefined);
      setActionMsg(kind === 'cancel' ? '已中止当前任务' : kind === 'accept' ? '已标记为已验收' : kind === 'builtin' ? '已切换 builtin 兜底重跑' : '已启动新一轮 Run');
      loadAll(activeTask.id); onRefresh();
    } catch (err) { setActionMsg(err instanceof Error ? err.message : '操作失败，请重试'); } finally { setProbing(false); }
  };

  const handleBottomSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const text = inputText.trim();
    if (!text || probing) return;
    setProbing(true);
    try {
      if (activeTask.status === 'running') {
        await pegasApi.steerTask(activeTask.id, text, runningMode, activeTask.activeRunId);
        setActionMsg(runningMode === 'append' ? '已排入下一轮，等本轮完成后自动执行' : runningMode === 'supersede' ? '已中止当前运行并启动新一轮' : '已发送实时纠偏插话 (steer)');
      } else if (!activeTask.mergedAt) {
        await pegasApi.reopenTask(activeTask.id, text, undefined, activeTask.status === 'failed' ? (activeTask.activeRunId ?? '') : undefined);
        setActionMsg('已带要求退回并拉起新一轮 Run');
      } else {
        const result = await pegasApi.sendMessage(text, 'auto', [], { taskId: activeTask.id });
        const newTask = result.task && result.task.id !== activeTask.id ? result.task : null;
        setActionMsg(newTask ? `已创建后续事项「${cleanTaskTitle(newTask.title)}」` : result.reply ?? '已发送。');
      }
      setInputText('');
      loadAll(activeTask.id); onRefresh();
    } catch (err) {
      setActionMsg(err instanceof Error ? err.message : '发送失败，请重试');
      loadAll(activeTask.id); onRefresh();
    } finally { setProbing(false); }
  };

  const bottomPlaceholder =
    activeTask.status === 'running'
      ? runningMode === 'append'
        ? '本轮完成后自动执行下一步指令…'
        : runningMode === 'supersede'
          ? '立刻中止当前轮次并按新指令重跑…'
          : '任务进行中：向当前轮次发送实时纠偏…'
      : !activeTask.mergedAt
        ? '针对此任务继续追问或退回修改…'
        : '已验收完结：输入新要求将派生继承上下文的新任务…';

  const padX = compact ? 'px-4' : 'px-5';

  return (
    <div className="flex flex-col h-full min-h-0 overflow-hidden" style={{ background: 'var(--bg-surface)' }}>
      {/* Live Status Header */}
      <header className={`${padX} py-3.5 border-b flex flex-wrap items-center justify-between gap-2.5 shrink-0`} style={{ borderColor: 'var(--border)' }}>
        <div className="min-w-0 flex items-center gap-2.5 flex-1">
          <TaskStatusDot status={activeTask.status} health={activeSnap?.health} />
          <div className="min-w-0">
            <div className="t-body font-semibold truncate" style={{ color: 'var(--ink)' }}>{displayTitle}</div>
            <div className="t-xs t-num truncate" style={{ color: 'var(--ink-3)' }}>
              {projectLabel} · {activeTask.executorId} · {activeTask.mergedAt ? '已验收' : canAccept ? '待验收' : taskStatusLabel(activeTask.status)}
              {activeTask.status === 'running' && (
                <> · 已运行 {formatElapsed((activeSnap?.elapsedSec ?? 0) + tickSec)} · <span style={{ color: hMeta.color }}>{hMeta.label}</span></>
              )}
            </div>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-1.5 shrink-0">
          {activeTask.status === 'running' && (
            <>
              <button type="button" disabled={probing} onClick={() => void handleProbeNow()} className="px-2.5 py-1 btn-sec t-xs font-medium inline-flex items-center gap-1">
                <RefreshCw size={12} strokeWidth={1.6} className={probing ? 'spin-subtle' : ''} />
                <span>巡检</span>
              </button>
              <button type="button" disabled={probing} onClick={() => void handleAction('cancel')} className="px-2.5 py-1 btn-sec t-xs font-medium inline-flex items-center gap-1" style={{ color: 'var(--danger)' }}>
                <OctagonX size={12} strokeWidth={1.6} />
                <span>中止</span>
              </button>
            </>
          )}
          {canAccept && (
            <button type="button" disabled={probing} onClick={() => void handleAction('accept')} className="px-3 py-1 btn-brand t-xs font-medium inline-flex items-center gap-1">
              <CheckCircle2 size={13} strokeWidth={1.7} />
              <span>验收</span>
            </button>
          )}
          {!activeTask.mergedAt && activeTask.status !== 'running' && activeTask.status !== 'queued' && activeTask.status !== 'waiting_approval' && activeTask.status !== 'waiting_continue' && (
            <button type="button" disabled={probing} onClick={() => void handleAction('reopen')} className="px-2.5 py-1 btn-sec t-xs font-medium inline-flex items-center gap-1">
              <RotateCcw size={12} strokeWidth={1.6} />
              <span>重跑</span>
            </button>
          )}
          {activeTask.status === 'failed' && activeTask.executorId !== 'builtin' && (
            <button type="button" disabled={probing} onClick={() => void handleAction('builtin')} className="px-2.5 py-1 btn-sec t-xs font-medium">
              builtin
            </button>
          )}
          {onExpandModal && (
            <button type="button" onClick={onExpandModal} title="全屏打开完整档案" aria-label="全屏打开完整档案" className="p-1.5 rounded-full hover-soft tr-fast" style={{ color: 'var(--ink-2)' }}>
              <Maximize2 size={14} strokeWidth={1.6} />
            </button>
          )}
          <button type="button" onClick={onClose} title="收起面板" aria-label="关闭档案" className="p-1.5 rounded-full hover-soft tr-fast" style={{ color: 'var(--ink-2)' }}>
            <X size={16} strokeWidth={1.6} />
          </button>
        </div>
      </header>

      {/* 4 Views Segmented Tabs */}
      <div className={`${padX} py-2 border-b flex items-center justify-between gap-2 shrink-0 overflow-x-auto`} style={{ borderColor: 'var(--border)', background: 'var(--bg-rail)' }}>
        <div className="inline-flex rounded-full p-0.5" style={{ background: 'var(--bg-soft)' }}>
          {([
            ['history', '完整历程'],
            ['map', '单事图谱'],
            ['artifacts', `产物 (${artifacts.length})`],
            ['audit', `审计 (${detail?.runs.length ?? 0})`],
          ] as const).map(([id, label]) => (
            <button
              key={id}
              type="button"
              onClick={() => setTab(id)}
              className="px-3 py-1 rounded-full t-xs whitespace-nowrap tr-fast"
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
        <span role="status" className="t-xs shrink-0" style={{ color: 'var(--ink-2)' }}>{actionMsg}</span>
      </div>

      {/* Main Scrollable Content */}
      <div className={`flex-1 overflow-y-auto clean-scroll ${compact ? 'p-4' : 'p-5'} space-y-4`}>
        {tab === 'history' && (
          <ArchiveHistoryView
            task={activeTask}
            detail={displayedDetail}
            tools={tools}
            liveActivity={activity}
            liveDelta={liveDelta}
            activeSnap={activeSnap}
            feedbacks={feedbacks}
            onSavedFeedback={(fb) => setFeedbacks((prev) => [fb, ...prev.filter((x) => x.runId !== fb.runId)])}
          />
        )}

        {tab === 'map' && (
          <SingleTaskCausalMap
            task={activeTask}
            detail={displayedDetail}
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
                {detail ? '暂无已登记产物。' : '暂无法显示产物。'}
              </div>
            )}
            {detail?.task.id === task.id && task.status === 'completed' && (
              <ProjectArtifactRegistration key={task.id} taskId={task.id} onRegistered={onProjectRegistered} />
            )}
          </div>
        )}

        {tab === 'audit' && <ArchiveAuditView detail={displayedDetail} />}
      </div>

      {/* Bottom Single-Task Dedicated Input */}
      {showComposer && <form onSubmit={(e) => void handleBottomSubmit(e)} className={`${padX} py-3 border-t space-y-2 shrink-0`} style={{ borderColor: 'var(--border)', background: 'var(--bg-rail)' }}>
        {activeTask.status === 'running' && (
          <div className="flex items-center gap-1.5 t-xs">
            {([
              ['append', '本轮完接续'],
              ['steer', '实时插话'],
              ['supersede', '中止重跑'],
            ] as const).map(([modeId, label]) => (
              <button
                key={modeId}
                type="button"
                onClick={() => setRunningMode(modeId)}
                className="px-2.5 py-0.5 rounded-full tr-fast"
                style={
                  runningMode === modeId
                    ? { background: 'var(--bg-surface)', color: 'var(--ink)', fontWeight: 500, boxShadow: 'var(--shadow-btn-secondary)' }
                    : { color: 'var(--ink-3)' }
                }
              >
                {label}
              </button>
            ))}
          </div>
        )}
        <div className="flex items-center gap-2">
          <input
            value={inputText}
            onChange={(e) => setInputText(e.target.value)}
            placeholder={bottomPlaceholder}
            className="flex-1 min-w-0 px-3.5 py-2 rounded-full t-sm focus:outline-none"
            style={{ background: 'var(--bg-surface)', color: 'var(--ink)', boxShadow: 'var(--shadow-btn-secondary)' }}
          />
          <button type="submit" disabled={!inputText.trim()} className="px-3.5 py-2 btn-ink t-xs font-medium inline-flex items-center gap-1.5 disabled:opacity-40 shrink-0">
            <Send size={13} strokeWidth={1.7} />
            <span>
              {activeTask.status === 'running'
                ? runningMode === 'append' ? '排队' : runningMode === 'supersede' ? '重跑' : '插话'
                : !activeTask.mergedAt ? '跟进' : '衍生'}
            </span>
          </button>
        </div>
      </form>}
    </div>
  );
};
