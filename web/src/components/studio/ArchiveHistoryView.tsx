import React, { useEffect, useMemo, useState } from 'react';
import { Activity, ChevronRight, CornerDownRight, FileText, GitBranch, MessageSquare } from 'lucide-react';
import type { Run, RunFeedback, Task, TaskLivenessSnapshot } from '@pegas/contracts';
import type { TaskDetailPayload } from '../../api/client.js';
import { MarkdownView } from '../MarkdownView.js';
import type { ToolCallItem } from '../tool-trace/RunToolTrace.js';
import { healthMeta } from './DotMatrixLoader.js';
import {
  auditRowsToActivity,
  formatDurationChinese,
  inferToolCategory,
  type ActivityEntry,
} from './run-activity-grouping.js';
import { LiveActivityStream } from './RunActivityStream.js';
import { RunFeedbackBar } from './RunFeedbackBar.js';

interface ArchiveHistoryViewProps {
  task: Task;
  detail: TaskDetailPayload | null;
  tools: ToolCallItem[];
  liveActivity?: ActivityEntry[];
  liveDelta: string;
  activeSnap?: TaskLivenessSnapshot;
  feedbacks: RunFeedback[];
  onSavedFeedback: (fb: RunFeedback) => void;
}

const TRIGGER_LABELS: Record<NonNullable<Run['triggerKind']>, string> = {
  initial: '首次',
  retry_sibling: '重跑',
  rework_child: '返工',
  resume_child: '续跑',
  edit_origin: '修改输入',
};

const STATUS_STYLE: Record<Run['status'], { label: string; color: string }> = {
  succeeded: { label: '已完成', color: 'var(--ok)' },
  running: { label: '执行中', color: 'var(--brand)' },
  queued: { label: '排队中', color: 'var(--ink-3)' },
  waiting_approval: { label: '已暂停', color: 'var(--warn)' },
  failed: { label: '失败', color: 'var(--err)' },
  superseded: { label: '已替代', color: 'var(--ink-3)' },
  cancelled: { label: '已中止', color: 'var(--ink-3)' },
};

function buildLineage(runs: Run[]): Array<{ run: Run; depth: number; label: string }> {
  const chronological = [...runs].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  const byId = new Set(chronological.map((r) => r.id));
  const children = new Map<string | null, Run[]>();
  for (const run of chronological) {
    const parentKey = run.parentRunId && byId.has(run.parentRunId) ? run.parentRunId : null;
    const list = children.get(parentKey) ?? [];
    list.push(run);
    children.set(parentKey, list);
  }
  const out: Array<{ run: Run; depth: number; label: string }> = [];
  const visit = (parentId: string | null, depth: number, prefix: string) => {
    const group = children.get(parentId) ?? [];
    group.forEach((run, idx) => {
      const suffix = group.length > 1 ? String.fromCharCode(97 + (idx % 26)) : '';
      const label = depth === 0 ? `#${idx + 1}${group.length > 1 ? suffix : ''}` : `${prefix}.${idx + 1}${suffix}`;
      out.push({ run, depth, label });
      visit(run.id, depth + 1, label);
    });
  };
  visit(null, 0, '');
  return out;
}

function mergeRunActivity(
  detail: TaskDetailPayload | null,
  selectedRun: Run | null,
  liveTools: ToolCallItem[],
  liveActivity: ActivityEntry[] = [],
): ActivityEntry[] {
  const runId = selectedRun?.id ?? null;
  const fromAudit = auditRowsToActivity(detail?.audit ?? [], runId);
  if (!selectedRun || selectedRun.status !== 'running') return fromAudit;

  const existingToolCount = fromAudit.filter((e) => e.kind === 'tool').length;
  const matchingLiveAct = liveActivity.filter((a) => !runId || !a.runId || a.runId === runId);
  if (matchingLiveAct.length > 0) {
    const existingIds = new Set(fromAudit.map((e) => e.id));
    const existingNotes = new Set(fromAudit.filter((e) => e.kind === 'note').map((e) => e.text.trim()));
    let skippedTools = 0;
    const extra = matchingLiveAct.filter((e) => {
      if (existingIds.has(e.id)) return false;
      if (e.kind === 'note') return !existingNotes.has(e.text.trim());
      if (skippedTools < existingToolCount) {
        skippedTools += 1;
        return false;
      }
      return true;
    });
    return extra.length > 0 ? [...fromAudit, ...extra] : fromAudit;
  }

  const matchingLive = liveTools.filter((t) => !runId || !t.runId || t.runId === runId);
  if (matchingLive.length <= existingToolCount) return fromAudit;

  const extraLive: ActivityEntry[] = matchingLive.slice(existingToolCount).map((t) => ({
    kind: 'tool',
    id: `live:${t.id}`,
    runId: runId ?? '',
    toolName: t.name,
    category: inferToolCategory(t.name),
    argsPreview: t.args,
    outputPreview: t.output || undefined,
    resultSummary: t.resultSummary,
    status: t.status === 'failed' ? 'error' : t.status === 'running' ? 'running' : 'done',
    exitCode: t.exitCode ?? null,
  }));
  return [...fromAudit, ...extraLive];
}

export const ArchiveHistoryView: React.FC<ArchiveHistoryViewProps> = ({
  task, detail, tools, liveActivity = [], liveDelta, activeSnap, feedbacks, onSavedFeedback,
}) => {
  const runs = detail?.runs ?? [];
  const nodes = useMemo(() => buildLineage(runs), [runs]);
  const [selectedRunId, setSelectedRunId] = useState<string | null>(null);
  const [goalOpen, setGoalOpen] = useState(false);
  const [watchdogOpen, setWatchdogOpen] = useState(false);
  const [eventsOpen, setEventsOpen] = useState(false);

  useEffect(() => {
    setSelectedRunId(task.activeRunId ?? runs[0]?.id ?? null);
  }, [task.id, task.activeRunId, runs.length]);

  const selectedRun = nodes.find((n) => n.run.id === selectedRunId)?.run ?? nodes[nodes.length - 1]?.run ?? null;
  const activity = useMemo(() => mergeRunActivity(detail, selectedRun, tools, liveActivity), [detail, selectedRun, tools, liveActivity]);
  const goalText = (task.clarifiedGoal || task.intent || '').trim();
  const hMeta = healthMeta(activeSnap?.health);
  const userEvents = (detail?.events ?? []).filter((e) => e.kind === 'user_message' || e.kind === 'project_reassigned');

  const durationMs = selectedRun?.startedAt
    ? Math.max(0, Date.parse(selectedRun.finishedAt ?? new Date().toISOString()) - Date.parse(selectedRun.startedAt))
    : null;
  const durationLabel = formatDurationChinese(durationMs);
  const selectedFeedback = feedbacks.find((f) => f.runId === (selectedRun?.id ?? task.activeRunId)) ?? null;

  return (
    <div className="space-y-4">
      {/* 1. Collapsible Original Goal (1-line summary by default so it never hijacks the viewport) */}
      <div className="pb-2.5 border-b space-y-2" style={{ borderColor: 'var(--border)' }}>
        <button
          type="button"
          onClick={() => setGoalOpen((v) => !v)}
          data-open={String(goalOpen)}
          className="disclosure-row w-full flex items-center gap-2 text-left t-sm py-0.5"
        >
          <FileText size={13} strokeWidth={1.6} className="shrink-0" />
          <span className="font-medium shrink-0">原始委托目标</span>
          {!goalOpen && <span className="truncate opacity-80">· {goalText}</span>}
          <span className="disclosure-chevron inline-flex items-center shrink-0 ml-auto">
            <ChevronRight size={14} strokeWidth={1.7} />
          </span>
        </button>
        {goalOpen && (
          <div
            className="rounded-[12px] border px-3.5 py-2.5 t-sm leading-relaxed whitespace-pre-wrap max-h-52 overflow-y-auto clean-scroll"
            style={{ background: 'var(--bg-canvas)', borderColor: 'var(--border)', color: 'var(--ink)' }}
          >
            {goalText}
          </div>
        )}
      </div>

      {/* 2. Compact Run Lineage Switcher (shown as tree when > 1 run) */}
      {nodes.length > 1 && (
        <div className="space-y-1.5">
          <div className="t-sm font-medium inline-flex items-center gap-1.5" style={{ color: 'var(--ink-3)' }}>
            <GitBranch size={13} strokeWidth={1.6} />
            <span>运行谱系（{nodes.length} 轮，点击切换）</span>
          </div>
          <div className="rounded-[12px] border divide-y overflow-hidden" style={{ borderColor: 'var(--border)' }}>
            {nodes.map(({ run, depth, label }) => {
              const active = run.id === selectedRun?.id;
              const st = STATUS_STYLE[run.status];
              return (
                <button
                  key={run.id}
                  type="button"
                  onClick={() => setSelectedRunId(run.id)}
                  className="w-full text-left px-3 py-2 flex items-center justify-between gap-2 t-sm tr-fast hover-soft"
                  style={{
                    paddingLeft: `${12 + Math.min(depth, 4) * 16}px`,
                    background: active ? 'var(--bg-hover)' : 'transparent',
                  }}
                >
                  <div className="flex items-center gap-2 min-w-0">
                    {depth > 0 && <CornerDownRight size={12} strokeWidth={1.6} style={{ color: 'var(--ink-3)' }} className="shrink-0" />}
                    <span className="t-mono font-semibold shrink-0" style={{ color: 'var(--ink)' }}>{label}</span>
                    <span className="px-1.5 py-0.5 rounded-full studio-well shrink-0" style={{ color: 'var(--ink-2)' }}>
                      {TRIGGER_LABELS[run.triggerKind ?? 'initial']}
                    </span>
                    <span className="t-mono shrink-0" style={{ color: 'var(--ink-3)' }}>{run.executorId}</span>
                    {run.triggerInstruction && <span className="truncate" style={{ color: 'var(--ink-2)' }}>· {run.triggerInstruction}</span>}
                  </div>
                  <div className="flex items-center gap-2 shrink-0">
                    <span className="font-medium" style={{ color: st.color }}>{st.label}</span>
                    <span className="t-num" style={{ color: 'var(--ink-3)' }}>{run.createdAt.slice(11, 16)}</span>
                  </div>
                </button>
              );
            })}
          </div>
        </div>
      )}

      {/* 3. Primary Stage: Selected Run's Codex-style Progressive Activity Stream */}
      <div className="space-y-3">
        {selectedRun && (
          <div className="flex flex-wrap items-center justify-between gap-2 t-sm" style={{ color: 'var(--ink-3)' }}>
            <div className="flex items-center gap-2 min-w-0">
              <span className="font-medium" style={{ color: STATUS_STYLE[selectedRun.status].color }}>
                {STATUS_STYLE[selectedRun.status].label}
              </span>
              {durationLabel && <span>· {durationLabel}</span>}
              <span className="t-mono">· {selectedRun.executorId}</span>
              {selectedRun.triggerInstruction && (
                <span className="truncate">· 指令：{selectedRun.triggerInstruction}</span>
              )}
            </div>
            <span className="t-mono">{selectedRun.id}</span>
          </div>
        )}

        {activity.length > 0 ? (
          <LiveActivityStream entries={activity} />
        ) : (
          <div className="t-sm py-2" style={{ color: 'var(--ink-3)' }}>
            {selectedRun?.status === 'running' ? '正在执行中，等待工具调用或阶段汇报…' : '本轮暂无记录的工具调用轨迹。'}
          </div>
        )}

        {/* Selected Run Delivery / Error */}
        {selectedRun?.summary && (
          <div className="pt-2 border-t space-y-2" style={{ borderColor: 'var(--border)' }}>
            <div className="t-sm font-medium" style={{ color: 'var(--ok)' }}>交付结论</div>
            <div className="t-body" style={{ color: 'var(--ink)' }}>
              <MarkdownView text={selectedRun.summary} />
            </div>
          </div>
        )}
        {selectedRun?.errorMessage && !selectedRun.summary && (
          <div className="rounded-[12px] border px-3.5 py-2.5 t-sm whitespace-pre-wrap" style={{ borderColor: 'var(--border)', color: 'var(--err)' }}>
            {selectedRun.errorMessage}
          </div>
        )}
      </div>

      {/* 4. Collapsible Watchdog Live Tail (unobtrusive single row until clicked) */}
      {(activeSnap || liveDelta) && (
        <div className="pt-2 border-t space-y-2" style={{ borderColor: 'var(--border)' }}>
          <button
            type="button"
            onClick={() => setWatchdogOpen((v) => !v)}
            data-open={String(watchdogOpen)}
            className="disclosure-row w-full flex items-center gap-2 text-left t-sm py-0.5"
          >
            <Activity size={13} strokeWidth={1.6} style={{ color: hMeta.color }} className="shrink-0" />
            <span>
              Watchdog 实时探针{activeSnap ? ` · ${hMeta.label} · ${activeSnap.processAlive ? '进程存活' : '槽位已释放'} · ${activeSnap.lastCheckedAt.slice(11, 19)}` : ''}
            </span>
            <span className="disclosure-chevron inline-flex items-center shrink-0 ml-auto">
              <ChevronRight size={14} strokeWidth={1.7} />
            </span>
          </button>
          {watchdogOpen && (
            <pre
              className="p-3 rounded-[12px] t-mono t-sm overflow-x-auto whitespace-pre-wrap max-h-48 overflow-y-auto clean-scroll"
              style={{ background: 'var(--code-bg)', color: 'var(--code-fg)' }}
            >
              {liveDelta || activeSnap?.tailPreview || activeSnap?.currentPhase || '等待实时输出…'}
            </pre>
          )}
        </div>
      )}

      {/* 5. Collapsible User Prompts / Steers Timeline */}
      {userEvents.length > 0 && (
        <div className="pt-2 border-t space-y-2" style={{ borderColor: 'var(--border)' }}>
          <button
            type="button"
            onClick={() => setEventsOpen((v) => !v)}
            data-open={String(eventsOpen)}
            className="disclosure-row w-full flex items-center gap-2 text-left t-sm py-0.5"
          >
            <MessageSquare size={13} strokeWidth={1.6} className="shrink-0" />
            <span>委托与纠偏记录 ({userEvents.length})</span>
            <span className="disclosure-chevron inline-flex items-center shrink-0 ml-auto">
              <ChevronRight size={14} strokeWidth={1.7} />
            </span>
          </button>
          {eventsOpen && (
            <div className="ml-1.5 pl-4 border-l space-y-2.5 pt-1" style={{ borderColor: 'var(--border)' }}>
              {userEvents.map((ev) => (
                <div key={ev.id} className="space-y-0.5">
                  <div className="t-sm t-num" style={{ color: 'var(--ink-3)' }}>
                    {ev.createdAt.slice(11, 16)} · {ev.kind === 'project_reassigned' ? '项目改绑' : '你的委托 / 纠偏'}
                  </div>
                  <div className="t-sm whitespace-pre-wrap" style={{ color: 'var(--ink)' }}>{ev.content}</div>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {/* 6. Run Feedback */}
      <div className="pt-2.5 border-t flex flex-wrap items-center justify-between gap-2" style={{ borderColor: 'var(--border)' }}>
        <span className="t-sm" style={{ color: 'var(--ink-3)' }}>该轮人工评测（沉淀至简报复盘）</span>
        <RunFeedbackBar
          runId={selectedRun?.id ?? task.activeRunId ?? `task:${task.id}`}
          taskId={task.id}
          initialFeedback={selectedFeedback}
          onSaved={onSavedFeedback}
        />
      </div>
    </div>
  );
};
