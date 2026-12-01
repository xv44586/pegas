import React, { useEffect, useMemo, useState } from 'react';
import { GitBranch, CornerDownRight } from 'lucide-react';
import type { Run, RunFeedback, Task } from '@pegas/contracts';
import { MarkdownView } from '../MarkdownView.js';
import { RunFeedbackBar } from './RunFeedbackBar.js';

interface RunLineageListProps {
  task: Task;
  runs: Run[];
  feedbacks: RunFeedback[];
  onSavedFeedback: (fb: RunFeedback) => void;
}

interface LineageNode {
  run: Run;
  depth: number;
  label: string;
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

function buildLineageTree(runs: Run[]): LineageNode[] {
  const chronological = [...runs].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  const byId = new Set(chronological.map((r) => r.id));
  const children = new Map<string | null, Run[]>();
  for (const run of chronological) {
    const parentKey = run.parentRunId && byId.has(run.parentRunId) ? run.parentRunId : null;
    const list = children.get(parentKey) ?? [];
    list.push(run);
    children.set(parentKey, list);
  }

  const out: LineageNode[] = [];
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

export const RunLineageList: React.FC<RunLineageListProps> = ({ task, runs, feedbacks, onSavedFeedback }) => {
  const nodes = useMemo(() => buildLineageTree(runs), [runs]);
  const [selectedId, setSelectedId] = useState<string | null>(null);

  useEffect(() => {
    setSelectedId(task.activeRunId ?? runs[0]?.id ?? null);
  }, [task.id, task.activeRunId, runs.length]);

  if (nodes.length === 0) return null;
  const selected = nodes.find((n) => n.run.id === selectedId)?.run ?? nodes[nodes.length - 1]!.run;
  const selectedFeedback = feedbacks.find((f) => f.runId === selected.id) ?? null;

  return (
    <div className="space-y-3">
      <div className="flex items-center justify-between">
        <span className="t-sm font-semibold inline-flex items-center gap-1.5" style={{ color: 'var(--ink-2)' }}>
          <GitBranch size={14} strokeWidth={1.6} />
          运行谱系（共 {nodes.length} 轮）
        </span>
      </div>

      <div className="rounded-[14px] border divide-y overflow-hidden" style={{ borderColor: 'var(--border)' }}>
        {nodes.map(({ run, depth, label }) => {
          const active = run.id === selected.id;
          const st = STATUS_STYLE[run.status];
          const trigger = TRIGGER_LABELS[run.triggerKind ?? 'initial'];
          return (
            <button
              key={run.id}
              type="button"
              onClick={() => setSelectedId(run.id)}
              className="w-full text-left px-3.5 py-2.5 flex items-center justify-between gap-2 tr-fast hover-soft"
              style={{
                paddingLeft: `${14 + Math.min(depth, 4) * 18}px`,
                background: active ? 'var(--bg-hover)' : 'transparent',
              }}
            >
              <div className="flex items-center gap-2 min-w-0">
                {depth > 0 && <CornerDownRight size={13} strokeWidth={1.6} style={{ color: 'var(--ink-3)' }} className="shrink-0" />}
                <span className="t-sm t-mono font-semibold shrink-0" style={{ color: 'var(--ink)' }}>{label}</span>
                <span className="px-1.5 py-0.5 rounded-full studio-well t-sm shrink-0" style={{ color: 'var(--ink-2)' }}>{trigger}</span>
                <span className="t-sm t-mono shrink-0" style={{ color: 'var(--ink-3)' }}>{run.executorId}</span>
                {run.triggerInstruction && (
                  <span className="t-sm truncate" style={{ color: 'var(--ink-2)' }}>· {run.triggerInstruction}</span>
                )}
              </div>
              <div className="flex items-center gap-2 shrink-0">
                <span className="t-sm font-medium" style={{ color: st.color }}>{st.label}</span>
                <span className="t-sm t-num" style={{ color: 'var(--ink-3)' }}>{run.createdAt.slice(11, 16)}</span>
              </div>
            </button>
          );
        })}
      </div>

      <div className="studio-well p-4 space-y-2.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="t-sm font-semibold" style={{ color: 'var(--ink)' }}>
            选中轮次：{selected.id} · {selected.executorId}
          </span>
          <span className="t-sm font-medium" style={{ color: STATUS_STYLE[selected.status].color }}>
            {STATUS_STYLE[selected.status].label}
          </span>
        </div>
        {selected.triggerInstruction && (
          <div className="t-sm" style={{ color: 'var(--ink-2)' }}>
            <span className="font-medium" style={{ color: 'var(--ink-3)' }}>触发指令：</span>
            {selected.triggerInstruction}
          </div>
        )}
        {selected.summary ? (
          <div className="max-h-56 overflow-y-auto clean-scroll pt-1">
            <MarkdownView text={selected.summary} />
          </div>
        ) : selected.errorMessage ? (
          <p className="t-sm whitespace-pre-wrap" style={{ color: 'var(--err)' }}>{selected.errorMessage}</p>
        ) : (
          <p className="t-sm" style={{ color: 'var(--ink-3)' }}>该轮暂无交付摘要。</p>
        )}
        <div className="pt-2 border-t flex flex-wrap items-center justify-between gap-2" style={{ borderColor: 'var(--border)' }}>
          <span className="t-sm" style={{ color: 'var(--ink-3)' }}>该轮人工评测</span>
          <RunFeedbackBar runId={selected.id} taskId={task.id} initialFeedback={selectedFeedback} onSaved={onSavedFeedback} />
        </div>
      </div>
    </div>
  );
};
