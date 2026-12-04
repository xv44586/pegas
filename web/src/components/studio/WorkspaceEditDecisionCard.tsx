import React from 'react';
import { ApiError, pegasApi, type PendingApprovalItem } from '../../api/client.js';
import { DecisionCard, type DecisionAction } from './DecisionCard.js';

export const isWorkspaceEditApproval = (id: string) => id.startsWith('workspace-edit:');

function readPreview(value: string): { target: string; before: string; after: string } | null {
  try {
    const parsed = JSON.parse(value);
    if (typeof parsed?.target === 'string' && typeof parsed.before === 'string' && typeof parsed.after === 'string') return parsed;
  } catch {
    return null;
  }
  return null;
}

export function WorkspaceEditDecisionCard({ approval, title, onRefresh, onOpenArchive }: {
  approval: PendingApprovalItem; title: string; onRefresh: () => void; onOpenArchive?: () => void;
}) {
  const preview = readPreview(approval.payloadPreview);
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
  if (preview && approval.payloadDigest && !approval.approvalLockMissing) {
    actions.push({ id: 'approve', label: '批准这次修改', variant: 'primary', onClick: () => decide('approved') });
  }
  actions.push(
    { id: 'reject', label: '附理由拒绝', variant: 'secondary', onClick: (note) => {
      if (!note) throw new Error('请填写拒绝理由，Pegas 会据此调整方案。');
      return decide('rejected', note);
    } },
    { id: 'abort', label: '中止事项', variant: 'danger', onClick: () => decide('rejected') },
  );

  return <DecisionCard
    badge="文件修改待批准"
    title={title}
    fallbackBackground=""
    fallbackDecision={preview?.target ?? approval.summary}
    fallbackImpact="批准后应用这次修改并续跑。附理由拒绝会按理由调整，中止会结束事项。"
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
