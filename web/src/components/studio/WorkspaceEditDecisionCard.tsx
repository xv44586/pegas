import React from 'react';
import { ApiError, pegasApi, type PendingApprovalItem } from '../../api/client.js';
import { DecisionCard, type DecisionAction } from './DecisionCard.js';

export const isWorkspaceEditApproval = (id: string) => id.startsWith('workspace-edit:');

function readPreview(value: string): { tool?: string; target: string; before: string; after: string } | null {
  try {
    const parsed = JSON.parse(value);
    if (typeof parsed?.target === 'string' && typeof parsed.before === 'string' && typeof parsed.after === 'string') return parsed;
  } catch {
    return null;
  }
  return null;
}

export function approvalSourceLabel(approval: PendingApprovalItem, tool?: string): string | undefined {
  const source = approval.taintSource;
  return [tool, source && `外部来源 ${source.serverId} / ${source.tool}`].filter(Boolean).join(' · ') || undefined;
}

export function WorkspaceEditDecisionCard({ approval, title, decisionSummary, onRefresh, onOpenArchive }: {
  approval: PendingApprovalItem; title: string; decisionSummary?: string; onRefresh: () => void; onOpenArchive?: () => void;
}) {
  const preview = readPreview(approval.payloadPreview);
  const tool = approval.operationTool === undefined && typeof preview?.tool === 'string' ? preview.tool : approval.operationTool ?? undefined;
  const skill = approval.operationTool === 'propose_skill';
  async function decide(decision: 'approved' | 'rejected', note?: string) {
    try {
      await pegasApi.resolveApproval(approval.id, decision, note, approval.payloadDigest);
      onRefresh();
    } catch (error) {
      if (error instanceof ApiError && [404, 409].includes(error.status)) onRefresh();
      throw error;
    }
  }
  const actions: DecisionAction[] = [];
  if (preview && approval.payloadDigest && !approval.approvalLockMissing && approval.operationTool !== null) {
    actions.push({ id: 'approve', label: skill ? '批准保存 Skill' : '批准这次修改', variant: 'primary', onClick: () => decide('approved') });
  }
  actions.push(
    { id: 'reject', label: '附理由拒绝', variant: 'secondary', onClick: (note) => {
      if (!note) throw new Error('请填写拒绝理由，Pegas 会据此调整方案。');
      return decide('rejected', note);
    } },
    { id: 'abort', label: '中止事项', variant: 'danger', onClick: () => decide('rejected') },
  );

  return <DecisionCard
    badge={skill ? '保存 Skill 待批准' : '文件修改待批准'}
    title={title}
    meta={approvalSourceLabel(approval, tool)}
    fallbackBackground=""
    fallbackDecision={decisionSummary ?? preview?.target ?? approval.summary}
    fallbackImpact={approval.operationTool === null ? '原操作已无法核对。你可以中止或附理由退回。'
      : skill ? '批准后保存 Skill 并续跑。附理由拒绝会按理由调整，中止会结束事项。'
        : '批准后应用这次修改并续跑。附理由拒绝会按理由调整，中止会结束事项。'}
    fields={preview ? <details className="t-sm">
      <summary className="cursor-pointer font-medium">查看修改前后</summary>
      <div role="region" aria-label="修改前后全文" tabIndex={0}
        className="studio-well mt-2 max-h-[min(10rem,25vh)] overflow-auto overscroll-contain p-3">
        <dl className="space-y-1 m-0">
          <dt>修改前</dt>
          <dd className="m-0"><pre className="m-0 t-mono whitespace-pre-wrap break-words">{preview.before}</pre></dd>
          <dt className="pt-2">修改后</dt>
          <dd className="m-0"><pre className="m-0 t-mono whitespace-pre-wrap break-words">{preview.after || '删除上述片段'}</pre></dd>
        </dl>
      </div>
    </details> : <p className="t-sm">无法读取本次操作详情。</p>}
    noteLabel="拒绝理由"
    deferRejectionNote
    actions={actions}
    onOpenArchive={onOpenArchive}
  />;
}
