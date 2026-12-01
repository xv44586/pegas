import React, { useState } from 'react';
import { BudgetPauseSchema, type BudgetDecision } from '@pegas/contracts';
import { pegasApi, type PendingApprovalItem } from '../../api/client.js';
import { DecisionCard } from './DecisionCard.js';

function readBudgetPause(payload: string) {
  try {
    const parsed = BudgetPauseSchema.safeParse(JSON.parse(payload).budgetPause);
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

export const BudgetDecisionCard: React.FC<{
  approval: PendingApprovalItem;
  title: string;
  onRefresh: () => void;
  onOpenArchive?: () => void;
}> = ({ approval, title, onRefresh, onOpenArchive }) => {
  const [scope, setScope] = useState('');
  const [steps, setSteps] = useState('100');
  const pause = readBudgetPause(approval.payloadPreview);
  const decide = async (choice: BudgetDecision) => {
    await pegasApi.resolveBudget(approval.id, choice);
    onRefresh();
  };
  return (
    <div id={approval.id} tabIndex={-1} aria-label={`${title}，等待选择是否继续`}>
      <DecisionCard
        badge="待继续"
        title={title}
        fallbackBackground={approval.summary}
        fallbackDecision="接受部分结果，或选择如何继续。"
        fallbackImpact="缩小范围或追加预算会从现有断点启动新一轮。接受部分结果会结束当前任务。"
        onOpenArchive={onOpenArchive}
        fields={pause && (
          <div className="space-y-3">
            <p className="t-sm" style={{ color: 'var(--ink-2)' }}>{pause.workerReported ? 'Worker 进展汇报' : '从工具记录保存的进展'}</p>
            <div className="grid gap-3 sm:grid-cols-2">
              {([['已完成', pause.progress.completed], ['剩余问题', pause.progress.remaining]] as const).map(([label, items]) => (
                <section key={label} className="studio-well p-3 t-sm min-w-0">
                  <h3 className="font-semibold">{label}</h3>
                  {items.length ? <ul className="pl-4 list-disc break-words">{items.map((item, index) => <li key={index}>{item}</li>)}</ul> : <p>暂无记录</p>}
                </section>
              ))}
            </div>
            <div className="grid gap-3 sm:grid-cols-[1fr_12rem]">
              <label className="flex flex-col gap-1 t-sm">
                缩小后的任务范围
                <textarea rows={2} maxLength={2000} value={scope} onChange={(event) => setScope(event.target.value)} className="studio-well px-3 py-2 rounded-[10px]" />
              </label>
              <label className="flex flex-col gap-1 t-sm">
                追加工具次数（1–100）
                <input type="number" min={1} max={100} step={1} value={steps} onChange={(event) => setSteps(event.target.value)} className="studio-well px-3 py-2 rounded-[10px]" />
              </label>
            </div>
          </div>
        )}
        actions={pause ? [
          { id: 'accept', label: '接受部分结果', variant: 'secondary', onClick: () => decide({ action: 'accept_partial' }) },
          { id: 'narrow', label: '缩小范围并续跑', variant: 'secondary', onClick: async () => {
            if (!scope.trim()) throw new Error('请先填写缩小后的任务范围。');
            await decide({ action: 'narrow_scope', scope: scope.trim() });
          } },
          { id: 'extend', label: '追加预算续跑', variant: 'primary', onClick: async () => {
            const count = Number(steps);
            if (!Number.isInteger(count) || count < 1 || count > 100) throw new Error('请填写 1 到 100 的整数。');
            await decide({ action: 'extend', steps: count });
          } },
        ] : []}
      />
    </div>
  );
};
