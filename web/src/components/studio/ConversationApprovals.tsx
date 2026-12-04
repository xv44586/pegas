import React from 'react';
import type { Project, Task } from '@pegas/contracts';
import { pegasApi, type PendingApprovalItem } from '../../api/client.js';
import { BudgetDecisionCard } from './BudgetDecisionCard.js';
import { cleanTaskTitle } from './conversation-feed.js';
import { DecisionCard } from './DecisionCard.js';
import { isWorkspaceEditApproval, WorkspaceEditDecisionCard } from './WorkspaceEditDecisionCard.js';

export interface ConversationApprovalsProps {
  approvals: PendingApprovalItem[];
  tasks: Task[];
  projects: Project[];
  onFocusTask: (task: Task) => void;
  onRefresh: () => void;
}

export const ConversationApprovals: React.FC<ConversationApprovalsProps> = ({
  approvals,
  tasks,
  projects,
  onFocusTask,
  onRefresh,
}) => {
  const projectName = (id: string | null) => projects.find((p) => p.id === id)?.name;

  return (
    <>
      {approvals.map((a) => {
        const linked = tasks.find((t) => t.id === a.taskId);
        const title = linked ? cleanTaskTitle(linked.title) : a.actionKind;
        if (isWorkspaceEditApproval(a.id)) return <WorkspaceEditDecisionCard key={a.id} approval={a} title={title}
          onRefresh={onRefresh} onOpenArchive={linked ? () => onFocusTask(linked) : undefined} />;
        if (a.actionKind === 'budget_override' && a.id.startsWith('budget:')) {
          return (
            <BudgetDecisionCard
              key={a.id}
              approval={a}
              title={title}
              onRefresh={onRefresh}
              onOpenArchive={linked ? () => onFocusTask(linked) : undefined}
            />
          );
        }
        const isHuman = a.actionKind === 'human_intervention';
        return (
          <DecisionCard
            key={a.id}
            badge={isHuman ? '需要人工介入' : '待你授权'}
            title={title}
            meta={linked ? `${projectName(linked.projectId) ?? '独立事项'} · ${linked.executorId}` : a.actionKind}
            decisionContext={a.decisionContext}
            fallbackBackground={isHuman ? a.summary : `后台任务执行「${a.actionKind}」时命中安全门控，已挂起等待确认。`}
            fallbackDecision={a.summary}
            fallbackImpact={isHuman ? '补充说明并继续后将从断点续跑；中止将结束当前任务' : '批准后将从断点自动续跑；拒绝后当前动作被拦截'}
            rawCommand={a.payloadPreview}
            notePlaceholder={isHuman ? '补充路径、处理结果或指示后点「继续执行」（可选）…' : undefined}
            actions={[
              { id: 'approve', label: isHuman ? '继续执行' : '批准执行', variant: 'primary', onClick: (note) => void pegasApi.resolveApproval(a.id, 'approved', note).then(onRefresh) },
              { id: 'reject', label: isHuman ? '中止任务' : '拒绝', variant: 'danger', onClick: (note) => void pegasApi.resolveApproval(a.id, 'rejected', note).then(onRefresh) },
            ]}
            onOpenArchive={linked ? () => onFocusTask(linked) : undefined}
          />
        );
      })}
    </>
  );
};
